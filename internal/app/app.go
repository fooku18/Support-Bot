package app

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"time"

	"lumi/internal/access"
	"lumi/internal/accounts"
	"lumi/internal/bot"
	"lumi/internal/coding"
	"lumi/internal/db"
	"lumi/internal/effect"
	"lumi/internal/llm"
	"lumi/internal/progress"
	"lumi/internal/run"
	"lumi/internal/secretbox"
	"lumi/internal/settings"
	"lumi/internal/slackapi"
	"lumi/internal/slacktransport"
	"lumi/internal/tool"
	"lumi/internal/ui"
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
	if err := current(ctx, d); err != nil {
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
	store.KnownModel = func(key string) bool { return models.Model(key).Key == key }
	guard := access.NewGuard(store, transport, time.Now)
	services := integrations(guard, log)
	ledger := &usage.Store{DB: d, Log: log}
	state := &health{db: d, slack: c.SlackAppToken != ""}
	var pages http.Handler
	if c.Pages.URL != "" {
		shown := ui.Config{Settings: store, Accounts: accounts.New(d, time.Now), Guard: guard, Toolbox: &tool.Toolbox{Settings: store, Kinds: services, Log: log}, Models: models, Usage: ledger, Slack: transport, Log: log, Now: time.Now}
		c.Pages.into(&shown)
		pages = ui.New(shown)
	} else {
		log.Warn("ADMIN_PUBLIC_URL is not set; the settings pages and the API are off")
	}
	hangUp, err := listen(c.Listen, state.routes(pages), log)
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
		}
	}()

	if err := store.HoldCredentials(ctx); err != nil {
		return err
	}
	effects := effect.New(d)
	board := progress.New(ctx, d, guard, log)
	tools := &tool.Toolbox{Settings: store, Kinds: services, Own: own(board), Log: log}
	composer := composer(c, d, guard, store, models, log)
	config := run.Config{
		DB: d, Guard: guard, Models: models, Effects: effects, Limits: run.Standard, Log: log, Now: time.Now, Sleep: pause,
		Dispatcher: &tool.Dispatcher{Guard: guard, Effects: effects, Latch: run.Latch(d), Log: log},
		Compose:    composer.Compose,
		Offer:      offer(tools),
		Observer:   board,
		Buttons:    bot.VoteButtons,
	}
	var work *coding.Service
	if c.Sandboxes.Image != "" {
		if work, err = codingIn(ctx, c.Sandboxes, d, box, log); err != nil {
			return err
		}
		config.Offer, config.Budget, config.Observer = offers(config.Offer, work.Offer), work.Budget(run.Standard), run.Observers{board, work}
	}
	engine := run.New(ctx, config)
	intake := bot.New(ctx, bot.Config{DB: d, Engine: engine, Settings: store, Guard: guard, Effects: effects, Models: models, Decider: replies, Ladder: ladder, People: composer.People, Kinds: kinds(tools), Log: log, Now: time.Now})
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
	go tools.Watch(ctx, tool.CheckEvery)
	go ledger.KeepShort(ctx)
	if work != nil {
		go work.Tend(ctx)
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
