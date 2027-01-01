package app

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"lumi/internal/access"
	"lumi/internal/accounts"
	"lumi/internal/assembly"
	"lumi/internal/bot"
	"lumi/internal/coding/publish"
	"lumi/internal/coding/review"
	"lumi/internal/db"
	"lumi/internal/effect"
	"lumi/internal/integrations/crosspost"
	"lumi/internal/integrations/slacktool"
	"lumi/internal/llm"
	"lumi/internal/opcache"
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
	effects := effect.New(d, time.Now)
	guard := access.NewGuard(store, effects, transport, log, time.Now)
	timer := trigger.New(trigger.Scheduler{DB: d, Guard: guard, Settings: store, Address: c.Pages.URL, Log: log, Now: time.Now})
	store.Timed = timer.Poke
	people := slackapi.NewPeople(time.Now)
	searches := slacktool.NewActions(time.Now)
	source := slacktool.Slack{Guard: guard, Settings: store, People: people, Actions: searches, Log: log, Now: time.Now, Folded: func(ctx context.Context, team, channel, thread string) (map[string]string, error) {
		return run.Folded(ctx, d, team, channel, thread)
	}}
	kinds := integrations(c, d, models, source)
	ledger := &usage.Store{DB: d, Log: log}
	state := &health{db: d, now: time.Now}
	if c.SlackAppToken != "" {
		state.hears(false)
	}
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
	stopWanted := ctx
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
	board := progress.New(ctx, d, guard, log)
	tools := &tool.Toolbox{Settings: store, Kinds: kinds, Own: own(board), Log: log}
	poster := crosspost.Poster{Guard: guard, Search: source.Channels, Log: log, Now: time.Now, Sleep: pause}
	reviews := review.New(review.Config{DB: d, GitLab: &publish.GitLab{Settings: store, Web: httpClient()}, Effects: effects, Log: log, Now: time.Now, Sleep: pause})
	config := assembly.Config{
		Bot:    bot.Config{DB: d, Settings: store, Guard: guard, Models: models, Decider: replies, Ladder: ladder, People: people, Kinds: described(kinds), PublicURL: c.Pages.URL, Searches: searches, Log: log, Now: time.Now},
		Limits: c.Sandboxes.limits(), Board: board, Watch: c.watch(), Sleep: pause,
		Parts: []run.Part{
			{Offer: offer(tools, board, searches, timer, poster.Tools()), Aside: func(ctx context.Context, r run.Run) string { return poster.Aside(ctx, r.ID) }},
			opcache.Cache{DB: d, Guard: guard, Now: time.Now}.Part(), board.Part(), reviews.Part(),
		},
	}
	if c.Sandboxes.Image != "" {
		if config.Work, err = codingIn(ctx, c.Sandboxes, codingNeeds{d, guard, box, store, models, board, effects, log}); err != nil {
			return err
		}
		config.Parts = append(config.Parts, config.Work.Part())
	}
	all := assembly.New(ctx, config)
	timer.Start = all.Engine.Wake
	if err := arrive(ctx, d, log); err != nil {
		return err
	}
	runs, events, err := all.Recover(ctx)
	if err != nil {
		return err
	}
	var beside sync.WaitGroup
	keep := func(name string, work func(ctx context.Context)) {
		beside.Go(func() { keepGoing(ctx, log, name, work) })
	}
	keep("the check of connections", func(ctx context.Context) { tools.Watch(ctx, tool.CheckEvery) })
	keep("schedules and follow-ups", timer.Run)
	keep("the search for open work", func(ctx context.Context) { lookAgain(ctx, all, log) })
	keep("deleting old data", func(ctx context.Context) { forget(ctx, d, ledger, log) })
	keep("recording ignored bots", all.Bot.RecordIgnored)
	keep("folding outdated messages", all.Engine.TendFolds)
	if config.Work != nil {
		keep("the care of sandboxes", config.Work.Tend)
		keep("following merge requests", all.Follower.Tend)
	}
	state.working.Store(true)
	log.Info("working", "continued_runs", runs, "open_events", events)
	if c.SlackAppToken != "" {
		socket := &slackapi.Socket{Transport: transport, AppToken: c.SlackAppToken, Handle: all.Bot.Receive, Connected: state.hears, Log: log}
		socket.Run(ctx)
	} else {
		log.Warn("SLACK_APP_TOKEN is not set; the bot hears nothing")
		<-ctx.Done()
	}
	state.working.Store(false)
	log.Info("stopping after the current writes")
	beside.Wait()
	all.Wait()
	leave(stopWanted, d, log)
	if cause := context.Cause(ctx); !errors.Is(cause, context.Canceled) {
		return cause
	}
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
	t.HTTP2 = &http.HTTP2Config{SendPingTimeout: 15 * time.Second}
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
