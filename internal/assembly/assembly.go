package assembly

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/internal/bot"
	"lumi/internal/coding"
	"lumi/internal/coding/follow"
	"lumi/internal/llm"
	"lumi/internal/progress"
	"lumi/internal/request"
	"lumi/internal/run"
	"lumi/internal/settings"
)

type Config struct {
	Bot    bot.Config
	Limits run.Limits
	Parts  []run.Part
	Board  *progress.Board
	Work   *coding.Service
	Watch  func(ctx context.Context, video []byte, mime string) (string, error)
	Sleep  func(ctx context.Context, d time.Duration)
}

type Assembly struct {
	Engine   *run.Engine
	Bot      *bot.Bot
	Follower *follow.Follower
	board    *progress.Board
	work     *coding.Service
}

func New(ctx context.Context, c Config) *Assembly {
	b, a := c.Bot, &Assembly{board: c.Board, work: c.Work}
	composer := &request.Composer{DB: b.DB, Guard: b.Guard, Settings: b.Settings, Models: b.Models, People: b.People, Watch: c.Watch, Now: b.Now, Log: b.Log}
	engine := run.Config{
		DB: b.DB, Guard: b.Guard, Models: b.Models, Limits: c.Limits, Log: b.Log, Now: b.Now, Sleep: c.Sleep, Compose: composer.Compose,
		Parts: append(c.Parts, composer.Part(), run.Part{Buttons: bot.VoteButtons}),
	}
	if c.Work != nil {
		engine.Parts = append(engine.Parts, run.Part{State: func(ctx context.Context, r run.Run) ([]any, string, error) { return a.Follower.State(ctx, r) }})
		c.Work.Texts = composer
		engine.Stage = c.Work.Stage(c.Limits)
		engine.Compose = func(ctx context.Context, r run.Run, channel settings.Channel) ([]llm.Block, error) {
			if r.Apart() {
				return a.Follower.Compose(ctx, r)
			}
			return composer.Compose(ctx, r, channel)
		}
	}
	a.Engine = run.New(ctx, engine)
	b.Engine = a.Engine
	a.Bot = bot.New(ctx, b)
	if c.Work != nil {
		a.Bot.OnClick(coding.CreateAction, a.change)
		a.Follower = follow.New(follow.Config{
			DB: b.DB, Guard: b.Guard, GitLab: c.Work.Publisher.GitLab, People: b.People, Say: a.Bot.News, Wake: a.Engine.Wake, Reshow: a.Engine.Reshow, Adopt: c.Work.Adopt, Log: b.Log, Now: b.Now, Sleep: c.Sleep,
		})
		a.Bot.Follow(a.Follower)
		a.Bot.OnClick(follow.ReadyAction, a.ready)
	}
	return a
}

func (a *Assembly) change(ctx context.Context, tx pgx.Tx, c bot.Click) (bot.Then, error) {
	conversation, notice, err := a.work.Create(ctx, tx, c.Subject, c.Value)
	if err != nil || notice != "" {
		return bot.Then{Tell: notice}, err
	}
	return bot.Then{Wake: []string{conversation}}, nil
}

func (a *Assembly) ready(ctx context.Context, tx pgx.Tx, c bot.Click) (bot.Then, error) {
	notice, err := a.Follower.Ready(ctx, tx, c.Subject, c.Value)
	return bot.Then{Tell: notice}, err
}

func (a *Assembly) Recover(ctx context.Context) (runs, events int, err error) {
	var problems [3]error
	if a.board != nil {
		problems[0] = a.board.Recover(ctx)
	}
	runs, problems[1] = a.Engine.Recover(ctx)
	events, problems[2] = a.Bot.Recover(ctx)
	return runs, events, errors.Join(problems[:]...)
}

func (a *Assembly) Wait() {
	a.Bot.Wait()
	a.Engine.Wait()
	if a.work != nil {
		a.work.Wait()
	}
	if a.board != nil {
		a.board.Wait()
	}
}
