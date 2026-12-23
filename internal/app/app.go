package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"lumi/internal/access"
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
	"lumi/internal/usage"
)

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
	pending, err := d.Pending(ctx)
	if err != nil {
		return fmt.Errorf("the database does not answer: %w", err)
	}
	if len(pending) > 0 {
		return fmt.Errorf("the database lacks %s; run `lumi migrate` first", strings.Join(pending, ", "))
	}
	box, err := secretbox.New(c.EncryptionKey)
	if err != nil {
		return fmt.Errorf("ENCRYPTION_KEY: %w", err)
	}
	models, err := catalog(c, d, log)
	if err != nil {
		return err
	}
	transport := &slacktransport.Transport{HTTP: httpClient(), Base: slacktransport.DefaultBase}
	store := settings.New(d, box)
	store.KnownModel = func(key string) bool { return models.Model(key).Key == key }
	guard := access.NewGuard(store, transport, time.Now)
	timer := trigger.New(trigger.Scheduler{DB: d, Guard: guard, Settings: store, Address: c.PublicURL, Log: log, Now: time.Now})
	store.Timed = timer.Poke
	var working, connected atomic.Bool
	listener, err := net.Listen("tcp", c.Listen)
	if err != nil {
		return err
	}
	routes := health(d, &working, &connected, c.SlackAppToken != "")
	if c.PublicURL != "" {
		routes.Handle(trigger.HooksUnder, timer.Hooks())
	} else {
		log.Warn("ADMIN_PUBLIC_URL is not set; webhooks are off")
	}
	web := &http.Server{Handler: routes, ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 2 * time.Minute}
	go web.Serve(listener)
	defer web.Close()
	log.Info("listening", "address", listener.Addr().String())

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
		}
	}()

	if err := store.HoldCredentials(ctx); err != nil {
		return err
	}
	effects := effect.New(d)
	board := progress.New(ctx, d, guard, log)
	people := slackapi.NewPeople(time.Now)
	searches := slacktool.NewActions(time.Now)
	tools := toolbox(slacktool.Slack{Guard: guard, Settings: store, People: people, Actions: searches, Log: log, Now: time.Now}, board)
	config := run.Config{
		DB: d, Guard: guard, Models: models, Effects: effects, Limits: run.Standard, Log: log, Now: time.Now, Sleep: pause,
		Dispatcher: &tool.Dispatcher{Guard: guard, Effects: effects, Latch: run.Latch(d), Log: log},
		Compose:    composer(c, d, guard, store, models, people, log).Compose,
		Offer:      offer(tools, board, searches, timer, crosspost.Tool(guard, log)),
		Observer:   board,
	}
	reviews := review.New(review.Config{DB: d, GitLab: &publish.GitLab{Settings: store, Web: httpClient()}, Effects: effects, Log: log, Now: time.Now, Sleep: pause})
	config.Offer, config.Aside = offers(config.Offer, reviews.Offer), reviews.Aside
	var work *coding.Service
	var follower *follow.Follower
	if c.Sandboxes.Image != "" {
		if work, err = codingIn(ctx, c.Sandboxes, codingNeeds{d, box, store, models, board, effects, log}); err != nil {
			return err
		}
		config.Offer, config.Stage, config.Observer, config.Buttons = offers(config.Offer, work.Offer), work.Stage(run.Standard), run.Observers{board, work}, work.Buttons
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
	intake := bot.New(ctx, bot.Config{DB: d, Engine: engine, Settings: store, Guard: guard, Effects: effects, Models: models, Kinds: kinds(tools), MaySearch: searches.Keep, Log: log, Now: time.Now})
	if work != nil {
		intake.OnClick(coding.CreateAction, createChange(work))
		follower = follow.New(follow.Config{
			DB: d, Guard: guard, GitLab: work.Publisher.GitLab, Effects: effects, Say: intake.News, Wake: engine.Wake, Adopt: work.Adopt, Log: log, Now: time.Now, Sleep: pause,
		})
		intake.Follow(follower)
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
	beside.Go(func() { tools.Watch(ctx, tool.CheckEvery) })
	beside.Go(func() { timer.Run(ctx) })
	if work != nil {
		beside.Go(func() { work.Tend(ctx) })
		beside.Go(func() { follower.Tend(ctx) })
		defer work.Wait()
	}
	working.Store(true)
	log.Info("working", "continued_runs", runs, "open_events", events)
	if c.SlackAppToken != "" {
		socket := &slackapi.Socket{Transport: transport, AppToken: c.SlackAppToken, Handle: intake.Receive, Connected: connected.Store, Log: log}
		socket.Run(ctx)
	} else {
		log.Warn("SLACK_APP_TOKEN is not set; the bot hears nothing")
		<-ctx.Done()
	}
	working.Store(false)
	log.Info("stopping after the current writes")
	beside.Wait()
	intake.Wait()
	engine.Wait()
	board.Wait()
	if cause := context.Cause(ctx); cause != nil && !errors.Is(cause, context.Canceled) {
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
	return &http.Client{Transport: t}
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

func health(d *db.DB, working, connected *atomic.Bool, slack bool) *http.ServeMux {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /livez", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusOK) })
	mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
		defer cancel()
		state := map[string]bool{"database": d.Ping(ctx) == nil, "working": working.Load(), "slack": connected.Load() || !slack}
		w.Header().Set("Content-Type", "application/json")
		if !state["database"] {
			w.WriteHeader(http.StatusServiceUnavailable)
		}
		json.NewEncoder(w).Encode(state)
	})
	return mux
}
