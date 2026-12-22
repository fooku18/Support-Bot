package main

import (
	"context"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"syscall"

	"lumi/internal/app"
	"lumi/internal/redact"
)

const usage = `lumi serve     work: Slack, agent, settings
lumi migrate   bring the database schema up to date
lumi egress    the way out of the sandboxes: a proxy to the allowed hosts`

func main() {
	log := app.NewLog(os.Stderr)
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, os.Args[1:], log); err != nil {
		fmt.Fprintln(os.Stderr, "lumi:", redact.Text(err.Error()))
		os.Exit(1)
	}
}

func run(ctx context.Context, args []string, log *slog.Logger) error {
	commands := map[string]func(context.Context, *slog.Logger) error{
		"serve":   configured(app.Serve),
		"migrate": configured(app.Migrate),
		"egress":  app.Egress,
	}
	if len(args) != 1 || commands[args[0]] == nil {
		return fmt.Errorf("unknown command\n%s", usage)
	}
	return commands[args[0]](ctx, log)
}

func configured(command func(context.Context, app.Config, *slog.Logger) error) func(context.Context, *slog.Logger) error {
	return func(ctx context.Context, log *slog.Logger) error {
		config, err := app.FromEnvironment()
		if err != nil {
			return err
		}
		return command(ctx, config, log)
	}
}
