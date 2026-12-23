package main

import (
	"context"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"

	"lumi/internal/app"
	"lumi/internal/redact"
	"lumi/internal/sandbox/daemon"
	"lumi/internal/sandbox/shim"
)

const usage = `lumi serve          work: Slack, agent, settings
lumi check          check the settings of the server, without database or network
lumi migrate        bring the database schema up to date
lumi import         take over the settings of the TypeScript version into an empty database; --dry-run only shows what would come over
lumi admin <name>   create an administrator, or let one in again, and print a new password
lumi token <name>   create an API token and print it
lumi ask            answer one question on the terminal and show how; posts nothing to Slack
lumi egress         the way out of the sandboxes: a proxy to the allowed hosts
lumi sandbox        the daemon inside a sandbox container
lumi sandbox-check  make a sandbox and prove that it works and is shut in`

func main() {
	if inside(os.Args) {
		return
	}
	log := app.NewLog(os.Stderr)
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, os.Args[1:], log); err != nil {
		fmt.Fprintln(os.Stderr, "lumi:", redact.Text(err.Error()))
		os.Exit(1)
	}
}

func inside(args []string) bool {
	switch name := filepath.Base(args[0]); {
	case name == "docker" || name == "docker-compose":
		code, err := shim.Run(name, args[1:])
		if err != nil {
			fmt.Fprintln(os.Stderr, "docker:", err)
		}
		os.Exit(code)
	case len(args) > 1 && args[1] == "sandbox-run":
		code, err := daemon.Supervise(args[2:])
		fail(err)
		os.Exit(code)
	case len(args) == 2 && args[1] == "sandbox":
		ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
		defer stop()
		fail(daemon.Serve(ctx))
	default:
		return false
	}
	return true
}

func fail(err error) {
	if err != nil {
		fmt.Fprintln(os.Stderr, "lumi:", err)
		os.Exit(1)
	}
}

func run(ctx context.Context, args []string, log *slog.Logger) error {
	if len(args) > 0 && args[0] == "ask" {
		return configured(func(ctx context.Context, c app.Config, _ *slog.Logger) error {
			return app.Ask(ctx, c, args[1:], os.Stdin, os.Stdout, app.NewQuietLog(os.Stderr))
		})(ctx, log)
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
