package app

import (
	"cmp"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/internal/access"
	"lumi/internal/db"
	"lumi/internal/effect"
	"lumi/internal/integrations/slacktool"
	"lumi/internal/llm"
	"lumi/internal/progress"
	"lumi/internal/redact"
	"lumi/internal/request"
	"lumi/internal/run"
	"lumi/internal/secretbox"
	"lumi/internal/settings"
	"lumi/internal/slackapi"
	"lumi/internal/slacktransport"
	"lumi/internal/tool"
	"lumi/internal/weblink"
)

const askUsage = `lumi ask [-channel C0123456789] [-model key] [-effort low|medium|high|xhigh|max] [-json] "question"
with - as the question it is read from the standard input`

type asked struct {
	question, channel, model, effort string
	json                             bool
}

func readAsk(args []string, in io.Reader) (asked, error) {
	var a asked
	flags := flag.NewFlagSet("ask", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	flags.StringVar(&a.channel, "channel", "", "")
	flags.StringVar(&a.model, "model", "", "")
	flags.StringVar(&a.effort, "effort", "", "")
	flags.BoolVar(&a.json, "json", false, "")
	if err := flags.Parse(args); err != nil {
		return a, fmt.Errorf("%w\n%s", err, askUsage)
	}
	a.question = strings.Join(flags.Args(), " ")
	if a.question == "-" {
		text, err := io.ReadAll(in)
		if err != nil {
			return a, err
		}
		a.question = string(text)
	}
	if a.question = strings.TrimSpace(a.question); a.question == "" {
		return a, errors.New("there is no question\n" + askUsage)
	}
	if a.effort != "" && !slices.Contains(settings.Efforts, a.effort) {
		return a, fmt.Errorf("-effort must be one of %s", strings.Join(settings.Efforts, ", "))
	}
	return a, nil
}

func Ask(ctx context.Context, c Config, args []string, in io.Reader, out io.Writer, log *slog.Logger) error {
	a, err := readAsk(args, in)
	if err != nil {
		return err
	}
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
	store := settings.New(d, box)
	if err := store.HoldCredentials(ctx); err != nil {
		return err
	}
	models, err := catalog(c, d, log)
	if err != nil {
		return err
	}
	if a.model != "" && models.Model(a.model).Key != a.model {
		return fmt.Errorf("-model %s names no entry of MODEL_CATALOG", a.model)
	}
	place, err := a.place(ctx, store)
	if err != nil {
		return err
	}
	t := newTrace(a, models)
	tried, err := try(ctx, a.question, place, askEngine(ctx, c, a, t, d, store, models, log), d)
	if err != nil {
		return err
	}
	if err := t.complete(ctx, tried, d); err != nil {
		return err
	}
	var text strings.Builder
	if a.json {
		show := json.NewEncoder(&text)
		show.SetIndent("", "  ")
		show.SetEscapeHTML(false)
		err = show.Encode(t)
	} else {
		text.WriteString(t.markdown())
	}
	if err == nil {
		_, err = io.WriteString(out, redact.Secrets(text.String()))
	}
	if err == nil && t.Outcome != answered && t.Outcome != questioned {
		err = errors.New("no answer: " + t.Answer)
	}
	return err
}

func (a asked) place(ctx context.Context, store *settings.Store) (settings.Channel, error) {
	if a.channel == "" {
		return settings.Channel{}, nil
	}
	found, err := store.ChannelsWithID(ctx, a.channel)
	if err != nil {
		return settings.Channel{}, err
	}
	i := slices.IndexFunc(found, func(c settings.Channel) bool { return c.Enabled })
	if i < 0 {
		return settings.Channel{}, fmt.Errorf("the bot is not turned on in the channel %s", a.channel)
	}
	return found[i], nil
}

func askEngine(ctx context.Context, c Config, a asked, t *trace, d *db.DB, store *settings.Store, models *llm.Catalog, log *slog.Logger) *run.Engine {
	guard := access.ForOperator(store, &slacktransport.Transport{HTTP: httpClient(), Base: slacktransport.DefaultBase}, time.Now, func(ctx context.Context, team, channel string) (settings.Channel, error) {
		var out settings.Channel
		if channel != "" {
			var err error
			if out, err = store.Channel(ctx, team, channel); err != nil {
				return out, err
			}
			if !out.Enabled {
				return out, &access.Denied{Reason: "channel_not_enabled"}
			}
		}
		out.Model, out.Effort = cmp.Or(a.model, out.Model), cmp.Or(a.effort, out.Effort)
		return out, nil
	})
	effects := effect.New(d)
	kinds := integrations(c, d, models, slacktool.Slack{Guard: guard, Settings: store, People: slackapi.NewPeople(time.Now), Actions: slacktool.NewActions(time.Now), Log: log, Now: time.Now})
	box := &tool.Toolbox{Settings: store, Kinds: kinds, Own: own(progress.New(ctx, d, guard, log)), Log: log}
	return run.New(ctx, run.Config{
		DB: d, Guard: guard, Models: models, Effects: effects, Limits: c.Sandboxes.limits(), Log: log, Now: time.Now, Sleep: pause,
		Dispatcher: &tool.Dispatcher{Guard: guard, Effects: effects, Latch: run.Latch(d), Log: log},
		Compose: func(ctx context.Context, r run.Run, channel settings.Channel) ([]llm.Block, error) {
			text := request.Opening(channel.Name, r.UserID, time.Now(), "") + r.Request
			return []llm.Block{{Kind: llm.Text, Text: text}}, weblink.Keep(ctx, d, r.ConversationID, r.Request)
		},
		Offer: func(ctx context.Context, r run.Run, _ settings.Channel) (tool.Offered, error) {
			return box.Offer(ctx, r.TeamID, r.ChannelID, r.ID, func(t tool.Tool) bool { return t.Name == slacktool.Search || t.Name == slacktool.Threads })
		},
		Observer: t,
		Trace:    t.step,
	})
}

func try(ctx context.Context, question string, place settings.Channel, engine *run.Engine, d *db.DB) (tried run.Tried, err error) {
	var conversation string
	id := "ask:" + rand.Text()
	start := run.Start{Subject: access.Subject{Team: place.TeamID, Channel: place.ChannelID, Thread: id}, EventKey: id, Kind: run.Ask, Text: question}
	if err := d.Tx(ctx, func(tx pgx.Tx) (err error) {
		conversation, _, err = run.Accept(ctx, tx, start)
		return err
	}); err != nil {
		return tried, err
	}
	defer func() {
		_, left := d.Exec(context.WithoutCancel(ctx), "delete from conversations where id = $1", conversation)
		err = errors.Join(err, left)
	}()
	return engine.Try(ctx, conversation)
}
