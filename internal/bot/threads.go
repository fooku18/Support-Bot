package bot

import (
	"context"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"

	"lumi/internal/render"
	"lumi/internal/run"
)

const (
	muted        = ":mute: Muted in this thread by %s. I reply again when someone mentions me here with a new request or sends `!unmute`. Scheduled follow-ups here are skipped while muted; `stop` cancels them."
	unmuted      = ":loud_sound: Unmuted in this thread by %s. Unprompted replies and scheduled follow-ups here can run again."
	restarted    = ":arrows_counterclockwise: Restarted by %s. My next reply starts a fresh conversation and rereads this thread."
	alreadyMuted = "Already muted."
	notMuted     = "Not muted."
	notActive    = "I’m not active in this thread."
	busy         = "I’m still working or waiting for an answer in this thread. Wait for the answer, or answer the question, then send `!restart`."
	whereMute    = "Muting works per thread: send `<@%s> !mute` inside the thread you mean. To stop unprompted replies in every thread, turn off follow-ups in `!config`."
	whereUnmute  = "Unmuting works per thread: send `<@%s> !unmute` inside the muted thread."
	whereRestart = "Restarting works per thread: send `<@%s> !restart` inside the thread you mean."
)

func (b *Bot) addThreadCommands() {
	b.OnCommand(Command{Name: "mute", Long: "in a thread: stop my unprompted replies there", Thread: true, Do: inThread(whereMute, muted, mute(true, alreadyMuted))})
	b.OnCommand(Command{Name: "unmute", Long: "in a thread: resume them", Thread: true, Do: inThread(whereUnmute, unmuted, mute(false, notMuted))})
	b.OnCommand(Command{Name: "restart", Direct: true, Long: "in a thread: my next reply starts a fresh conversation that rereads the thread", Thread: true, Do: inThread(whereRestart, restarted, restart)})
}

func inThread(where, done string, change func(ctx context.Context, t *run.Thread) (refusal string, err error)) func(context.Context, Call) (Work, error) {
	return func(_ context.Context, c Call) (Work, error) {
		if c.Thread == c.Source {
			if c.Direct() {
				return tells(strings.Replace(where, "<@%s> ", "", 1)), nil
			}
			return tells(fmt.Sprintf(where, c.Bot)), nil
		}
		return func(ctx context.Context, tx pgx.Tx) (Then, error) {
			t, err := run.Lock(ctx, tx, c.Subject)
			if err != nil {
				return Then{}, err
			}
			if t == nil {
				return says(notActive)
			}
			refusal, err := change(ctx, t)
			if err != nil || refusal != "" {
				return Then{Tell: refusal}, err
			}
			return Then{Say: []Reply{{Subject: c.Subject.OfThread(), After: c.Source, Text: fmt.Sprintf(done, render.Person(c.User))}}}, nil
		}, nil
	}
}

func mute(on bool, already string) func(ctx context.Context, t *run.Thread) (string, error) {
	return func(ctx context.Context, t *run.Thread) (string, error) {
		if t.Muted == on {
			return already, nil
		}
		return "", t.Mute(ctx, on)
	}
}

func restart(ctx context.Context, t *run.Thread) (string, error) {
	done, err := t.Restart(ctx)
	if err == nil && !done {
		return busy, nil
	}
	return "", err
}
