package app

import (
	"context"
	"crypto/rand"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/internal/coding"
)

const checkUsage = `lumi sandbox-check -allowed registry.npmjs.org [-image registry.example.com/group/image:1] [host:port ...]
-allowed is a host the sandboxes may reach, -image an image they may pull, and nothing in a sandbox may reach a host:port named after them`

func CheckSandboxes(ctx context.Context, c Config, args []string, out io.Writer) error {
	var i coding.Isolation
	flags := flag.NewFlagSet("sandbox-check", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	flags.StringVar(&i.Allowed, "allowed", "", "")
	flags.StringVar(&i.Image, "image", "", "")
	if err := flags.Parse(args); err != nil {
		return fmt.Errorf("%w\n%s", err, checkUsage)
	}
	if i.Allowed == "" {
		return errors.New("-allowed names no host\n" + checkUsage)
	}
	if !strings.Contains(i.Allowed, ":") {
		i.Allowed += ":443"
	}
	if c.Sandboxes.Image == "" {
		return errors.New("SANDBOX_IMAGE is not set, so this server has no sandboxes")
	}
	database, err := pgx.ParseConfig(c.DatabaseURL)
	if err != nil {
		return errors.New("DATABASE_URL cannot be read")
	}
	i.Closed = append(i.Closed, net.JoinHostPort(database.Host, fmt.Sprint(database.Port)))
	if host := os.Getenv("KUBERNETES_SERVICE_HOST"); host != "" {
		i.Closed = append(i.Closed, net.JoinHostPort(host, os.Getenv("KUBERNETES_SERVICE_PORT")))
	}
	i.Closed = append(i.Closed, flags.Args()...)
	runtime, err := c.Sandboxes.runtime("check")
	if err != nil {
		return err
	}
	key := rand.Text()
	return coding.Config{Runtime: runtime, HTTP: &http.Client{}, Key: func(string) string { return key }, Now: time.Now, Sleep: pause}.
		Isolated(ctx, i, func(line string) { fmt.Fprintln(out, line) })
}
