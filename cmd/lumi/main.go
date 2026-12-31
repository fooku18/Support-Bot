package main

import (
	"context"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"slices"
	"strings"
	"syscall"

	"lumi/cmd/lumi/inside"
	"lumi/internal/app"
	"lumi/internal/redact"
)

const usage = `lumi serve          work: Slack, agent, settings
lumi check          check the settings of the server, without database or network
lumi migrate        bring the database schema up to date
lumi import         take over the settings of the TypeScript version into an empty database; --dry-run only shows what would come over
lumi admin <name>   create an administrator, or let one in again, and print a new password
lumi token <name>   create an API token and print it
lumi ask            answer one question on the terminal and show how; posts nothing to Slack
lumi decide         ask the model that decides on unasked replies about known cases from the standard input
lumi egress         the way out of the sandboxes: a proxy to the allowed hosts
lumi sandbox        the daemon inside a sandbox container
lumi sandbox-check  make a sandbox and prove that it works and is shut in`

func main() {
	if inside.Run(os.Args) {
		return
	}
	log := app.NewLog(os.Stderr)
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	args := os.Args[1:]
	if err := run(ctx, args, log); err != nil {
		if slices.Equal(args, []string{"serve"}) || slices.Equal(args, []string{"egress"}) {
			log.Error("the process ends", "error", err)
		} else {
			fmt.Fprintln(os.Stderr, "lumi:", redact.Text(err.Error()))
		}
		os.Exit(1)
	}
}

func run(ctx context.Context, args []string, log *slog.Logger) error {
	if len(args) > 0 && args[0] == "ask" {
		return configured(func(ctx context.Context, c app.Config, _ *slog.Logger) error {
			return app.Ask(ctx, c, args[1:], os.Stdin, os.Stdout, app.NewQuietLog(os.Stderr))
		})(ctx, log)
	}
	if len(args) > 0 && args[0] == "decide" {
		return app.Decide(ctx, args[1:], os.Stdin, os.Stdout)
	}
	if len(args) > 0 && args[0] == "sandbox-check" {
		return configured(func(ctx context.Context, c app.Config, _ *slog.Logger) error {
			return app.CheckSandboxes(ctx, c, args[1:], os.Stdout)
		})(ctx, log)
	}
	commands := map[string]func(context.Context, *slog.Logger) error{
		"serve":            configured(app.Serve),
		"check":            configured(app.Check),
		"migrate":          configured(app.Migrate),
		"import":           printed(func(ctx context.Context, c app.Config) (string, error) { return app.Import(ctx, c, log, false) }),
		"import --dry-run": printed(func(ctx context.Context, c app.Config) (string, error) { return app.Import(ctx, c, log, true) }),
		"egress":           app.Egress,
	}
	if len(args) == 2 {
		commands["admin "+args[1]] = printed(func(ctx context.Context, c app.Config) (string, error) { return app.Admin(ctx, c, args[1]) })
		commands["token "+args[1]] = printed(func(ctx context.Context, c app.Config) (string, error) { return app.Token(ctx, c, args[1]) })
	}
	command := commands[strings.Join(args, " ")]
	if command == nil {
		return fmt.Errorf("unknown command\n%s", usage)
	}
	return command(ctx, log)
}

func printed(command func(context.Context, app.Config) (string, error)) func(context.Context, *slog.Logger) error {
	return configured(func(ctx context.Context, config app.Config, _ *slog.Logger) error {
		text, err := command(ctx, config)
		if err == nil {
			fmt.Println(text)
		}
		return err
	})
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
