package app

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"

	"lumi/internal/access"
	"lumi/internal/accounts"
	"lumi/internal/bot"
	"lumi/internal/coding"
	"lumi/internal/coding/follow"
	"lumi/internal/coding/publish"
	"lumi/internal/coding/review"
	"lumi/internal/db"
	"lumi/internal/effect"
	"lumi/internal/integrations/crosspost"
	"lumi/internal/integrations/slacktool"
	"lumi/internal/llm"
	"lumi/internal/progress"
	"lumi/internal/run"
	"lumi/internal/secretbox"
	"lumi/internal/settings"
	"lumi/internal/slackapi"
	"lumi/internal/slacktransport"
	"lumi/internal/tool"
	"lumi/internal/trigger"
	"lumi/internal/ui"
	"lumi/internal/usage"
)

func Check(_ context.Context, _ Config, log *slog.Logger) error {
	log.Info("the settings are complete; the database and the network were not tried")
	return nil
}

func Migrate(ctx context.Context, c Config, log *slog.Logger) error {
	d, err := db.Open(ctx, c.DatabaseURL)
	if err != nil {
		return err
	}
	defer d.Close()
	applied, err := d.Migrate(ctx)
	if err == nil {
		log.Info("database is current", "applied", applied)
	}
	return err
}

func Serve(ctx context.Context, c Config, log *slog.Logger) error {
	d, err := db.Open(ctx, c.DatabaseURL)
	if err != nil {
		return err
	}
	defer d.Close()
	if err := usable(ctx, d, log); err != nil {
		return err
	}
	box, err := secretbox.New(c.EncryptionKey)
	if err != nil {
		return fmt.Errorf("ENCRYPTION_KEY: %w", err)
	}
	models, err := catalog(c, d, log)
	if err != nil {
		return err
	}
	replies, err := decider(c.ReplyModel, models)
	if err != nil {
		return err
	}
	ladder, err := bot.ParseLadder(c.Ladder, models)
	if err != nil {
		return err
	}
	transport := &slacktransport.Transport{HTTP: httpClient(), Base: slacktransport.DefaultBase}
	store := settings.New(d, box)
	store.KnownModel = lists(models)
	guard := access.NewGuard(store, transport, time.Now)
	timer := trigger.New(trigger.Scheduler{DB: d, Guard: guard, Settings: store, Address: c.Pages.URL, Log: log, Now: time.Now})
	store.Timed = timer.Poke
	people := slackapi.NewPeople(time.Now)
	searches := slacktool.NewActions(time.Now)
	source := slacktool.Slack{Guard: guard, Settings: store, People: people, Actions: searches, Log: log, Now: time.Now}
	kinds := integrations(c, d, models, source)
	ledger := &usage.Store{DB: d, Log: log}
	state := &health{db: d, slack: c.SlackAppToken != ""}
	var pages http.Handler
	if c.Pages.URL != "" {
		shown := ui.Config{Settings: store, Accounts: accounts.New(d, time.Now), Guard: guard, Toolbox: &tool.Toolbox{Settings: store, Kinds: kinds, Log: log}, Models: models, Usage: ledger, Slack: transport, People: people, Log: log, Now: time.Now}
		c.Pages.into(&shown)
		pages = ui.New(shown)
	} else {
		log.Warn("ADMIN_PUBLIC_URL is not set; the settings pages, the API and webhooks are off")
	}
	if err := errors.Join(store.HoldCredentials(ctx), c.Sandboxes.possible()); err != nil {
		return err
	}
	hangUp, err := listen(c.Listen, state.routes(pages, timer.Hooks()), log)
	if err != nil {
		return err
	}
	defer hangUp()

	leader, err := d.Lead(ctx, func() { log.Info("another process is working; waiting until it has gone") })
	if err != nil {
		if ctx.Err() != nil {
			return nil
		}
		return err
	}
	defer leader.Release()
	ctx, stop := context.WithCancelCause(ctx)
	defer stop(nil)
	go func() {
		if err := leader.Lost(ctx); err != nil {
			stop(err)
			endIfSilent(d, log)
		}
	}()

	if err := store.HoldCredentials(ctx); err != nil {
		return err
	}
	effects := effect.New(d)
	board := progress.New(ctx, d, guard, log)
	tools := &tool.Toolbox{Settings: store, Kinds: kinds, Own: own(board), Log: log}
	config := run.Config{
		DB: d, Guard: guard, Models: models, Effects: effects, Limits: c.Sandboxes.limits(), Log: log, Now: time.Now, Sleep: pause,
		Dispatcher: &tool.Dispatcher{Guard: guard, Effects: effects, Latch: run.Latch(d), Log: log},
		Compose:    composer(c, d, guard, store, models, people, log).Compose,
		Offer:      offer(tools, board, searches, timer, crosspost.Tool(guard, source.Channels, log)),
		Observer:   board,
		Buttons:    bot.VoteButtons,
	}
	reviews := review.New(review.Config{DB: d, GitLab: &publish.GitLab{Settings: store, Web: httpClient()}, Effects: effects, Log: log, Now: time.Now, Sleep: pause})
	config.Offer, config.Aside = offers(config.Offer, reviews.Offer), reviews.Aside
	var work *coding.Service
	var follower *follow.Follower
	if c.Sandboxes.Image != "" {
		if work, err = codingIn(ctx, c.Sandboxes, codingNeeds{d, box, store, models, board, effects, log}); err != nil {
			return err
		}
		config.Offer, config.Stage, config.Observer = offers(config.Offer, work.Offer), work.Stage(config.Limits), run.Observers{board, work}
		config.Buttons = run.Below(work.Buttons, bot.VoteButtons)
		config.Aside = func(ctx context.Context, r run.Run) string {
			return strings.TrimSpace(work.Aside(ctx, r) + "\n\n" + reviews.Aside(ctx, r))
		}
		fromSlack := config.Compose
		config.Compose = func(ctx context.Context, r run.Run, channel settings.Channel) ([]llm.Block, error) {
			if r.Apart() {
				return follower.Compose(ctx, r)
			}
			return fromSlack(ctx, r, channel)
		}
	}
	engine := run.New(ctx, config)
	timer.Start = engine.Wake
	listener := bot.Config{DB: d, Engine: engine, Settings: store, Guard: guard, Effects: effects, Models: models, Decider: replies, Ladder: ladder, People: people, Kinds: described(kinds), PublicURL: c.Pages.URL, MaySearch: searches.Keep, Log: log, Now: time.Now}
	if work != nil {
		listener.OnCode = coding.OnCode
	}
	intake := bot.New(ctx, listener)
	if work != nil {
		intake.OnClick(coding.CreateAction, createChange(work))
		follower = follow.New(follow.Config{
			DB: d, Guard: guard, GitLab: work.Publisher.GitLab, Effects: effects, Say: intake.News, Wake: engine.Wake, Adopt: work.Adopt, Log: log, Now: time.Now, Sleep: pause,
		})
		intake.Follow(follower)
	}
	if err := arrive(ctx, d, log); err != nil {
		return err
	}
	if err := board.Recover(ctx); err != nil {
		return err
	}
	runs, err := engine.Recover(ctx)
	if err != nil {
		return err
	}
	events, err := intake.Recover(ctx)
	if err != nil {
		return err
	}
	var beside sync.WaitGroup
	keep := func(name string, work func(ctx context.Context)) {
		beside.Go(func() { keepGoing(ctx, log, name, work) })
	}
	keep("the check of connections", func(ctx context.Context) { tools.Watch(ctx, tool.CheckEvery) })
	keep("schedules and follow-ups", timer.Run)
	keep("the search for open work", func(ctx context.Context) {
		lookAgain(ctx, log, board.Recover, counted(engine.Recover), counted(intake.Recover))
	})
	keep("deleting old data", func(ctx context.Context) { forget(ctx, d, ledger, log) })
	if work != nil {
		keep("the care of sandboxes", work.Tend)
		keep("following merge requests", follower.Tend)
		defer work.Wait()
	}
	state.working.Store(true)
	log.Info("working", "continued_runs", runs, "open_events", events)
	if c.SlackAppToken != "" {
		socket := &slackapi.Socket{Transport: transport, AppToken: c.SlackAppToken, Handle: intake.Receive, Connected: state.connected.Store, Log: log}
		socket.Run(ctx)
	} else {
		log.Warn("SLACK_APP_TOKEN is not set; the bot hears nothing")
		<-ctx.Done()
	}
	state.working.Store(false)
	log.Info("stopping after the current writes")
	beside.Wait()
	intake.Wait()
	engine.Wait()
	board.Wait()
	if cause := context.Cause(ctx); cause != nil && !errors.Is(cause, context.Canceled) {
		return cause
	}
	leave(d, log)
	return nil
}

func pause(ctx context.Context, d time.Duration) {
	select {
	case <-ctx.Done():
	case <-time.After(d):
	}
}

func httpClient() *http.Client {
	t := http.DefaultTransport.(*http.Transport).Clone()
	t.MaxIdleConnsPerHost = 32
	t.ResponseHeaderTimeout = 5 * time.Minute
	return &http.Client{Transport: t}
}

func lists(models *llm.Catalog) func(key string) bool {
	return func(key string) bool { return models.Model(key).Key == key }
}

func catalog(c Config, d *db.DB, log *slog.Logger) (*llm.Catalog, error) {
	client := httpClient()
	models, err := llm.Open(c.Models, c.DefaultModel, c.Connections, client, func(m llm.Model, attempt int, f *llm.Failure, wait time.Duration) {
		log.Warn("model request failed", "model", m.Key, "attempt", attempt, "status", f.Status, "reason", f.Reason, "again", wait >= 0, "wait", max(wait, 0).String())
	})
	if err != nil {
		return nil, err
	}
	models.Record = (&usage.Store{DB: d, Prices: &usage.Prices{HTTP: client, Gateway: c.Connections.Gateway, Regional: c.Connections.Regional()}, Log: log}).Record
	return models, nil
}
