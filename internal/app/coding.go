package app

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/internal/bot"
	"lumi/internal/coding"
	"lumi/internal/coding/box"
	"lumi/internal/coding/box/docker"
	"lumi/internal/coding/box/kubernetes"
	"lumi/internal/coding/depot"
	"lumi/internal/coding/publish"
	"lumi/internal/db"
	"lumi/internal/effect"
	"lumi/internal/llm"
	"lumi/internal/progress"
	"lumi/internal/run"
	"lumi/internal/secretbox"
	"lumi/internal/settings"
	"lumi/internal/tool"
)

const serviceAccount = "/var/run/secrets/kubernetes.io/serviceaccount"

type Sandboxes struct {
	Image       string
	PodTemplate string
	Network     string
	Proxy       string
	Most        string
	DockerHost  string
	template    kubernetes.Template
	most        int
}

func (s Sandboxes) limits() run.Limits {
	if s.Image != "" {
		return run.WithSandbox
	}
	return run.Standard
}

func (s *Sandboxes) read() error {
	if s.Image == "" {
		if s.PodTemplate != "" || s.Network != "" {
			return errors.New("SANDBOX_IMAGE is not set, but SANDBOX_POD_TEMPLATE or SANDBOX_NETWORK is: set the image, or neither")
		}
		return nil
	}
	if (s.PodTemplate == "") == (s.Network == "") {
		return errors.New("SANDBOX_IMAGE needs either SANDBOX_POD_TEMPLATE_FILE, to run sandboxes in Kubernetes, or SANDBOX_NETWORK, to run them with Docker")
	}
	var problems []error
	var err error
	if s.PodTemplate != "" {
		if s.template, err = kubernetes.Parse([]byte(s.PodTemplate)); err != nil {
			problems = append(problems, fmt.Errorf("SANDBOX_POD_TEMPLATE: %w", err))
		}
	} else if _, err = docker.New(s.DockerHost, "", s.Image, s.Network, s.Proxy); err != nil {
		problems = append(problems, err)
	}
	if at, err := url.Parse(s.Proxy); s.Proxy != "" && (err != nil || at.Scheme != "http" || at.Host == "") {
		problems = append(problems, errors.New("SANDBOX_PROXY must be an address such as http://egress:3128"))
	}
	if s.most, err = strconv.Atoi(s.Most); err != nil || s.most < 1 {
		problems = append(problems, errors.New("SANDBOX_MAX must be a number of at least 1"))
	}
	return errors.Join(problems...)
}

func (s *Sandboxes) runtime(installation string) (box.Runtime, error) {
	if s.PodTemplate != "" {
		return kubernetes.New(os.Getenv, serviceAccount, installation, s.Image, s.Proxy, s.template)
	}
	return docker.New(s.DockerHost, installation, s.Image, s.Network, s.Proxy)
}

func (s *Sandboxes) possible() error {
	if s.Image == "" {
		return nil
	}
	_, err := s.runtime("")
	return err
}

type codingNeeds struct {
	db       *db.DB
	keys     *secretbox.Box
	settings *settings.Store
	models   *llm.Catalog
	board    *progress.Board
	effects  *effect.Store
	log      *slog.Logger
}

func codingIn(ctx context.Context, s Sandboxes, n codingNeeds) (*coding.Service, error) {
	d, log := n.db, n.log
	installation, err := coding.Installation(ctx, d)
	if err != nil {
		return nil, err
	}
	runtime, err := s.runtime(installation)
	if err != nil {
		return nil, err
	}
	dir := filepath.Join(os.TempDir(), "lumi-projects-"+installation)
	if err := errors.Join(os.RemoveAll(dir), os.MkdirAll(dir, 0o700)); err != nil {
		return nil, fmt.Errorf("the server needs a directory for the projects it clones: %w", err)
	}
	gitlab := &publish.GitLab{Settings: n.settings, Web: httpClient()}
	return coding.New(ctx, coding.Config{
		DB: d, Runtime: runtime, Depot: &depot.Depot{Dir: dir}, Reach: gitlab.Reach, ReadsOnly: gitlab.ReadsOnly, Find: gitlab.Find, Unfit: gitlab.Unfit, Most: s.most, Pin: n.board.Pin, Meanwhile: n.board.Meanwhile,
		HTTP: sandboxClient(), Log: log, Now: time.Now, Sleep: pause,
		Key:       func(name string) string { return n.keys.Derive("sandbox:" + name) },
		Models:    n.models,
		Publisher: &publish.Publisher{GitLab: gitlab, DB: d, Effects: n.effects, Log: log, Sleep: pause},
	}), nil
}

func sandboxClient() *http.Client {
	return &http.Client{Transport: &http.Transport{IdleConnTimeout: time.Minute, MaxIdleConnsPerHost: 8}}
}

func createChange(work *coding.Service) bot.Action {
	return func(ctx context.Context, tx pgx.Tx, c bot.Click) (bot.Then, error) {
		conversation, notice, err := work.Create(ctx, tx, c.Subject, c.Value)
		if err != nil || notice != "" {
			return bot.Then{Tell: notice}, err
		}
		return bot.Then{Wake: []string{conversation}}, nil
	}
}

func offers(all ...run.Offer) run.Offer {
	return func(ctx context.Context, r run.Run, channel settings.Channel) (tool.Offered, error) {
		var out tool.Offered
		for _, one := range all {
			more, err := one(ctx, r, channel)
			if err != nil {
				return tool.Offered{}, err
			}
			out.Tools, out.System, out.Searches = slices.Concat(out.Tools, more.Tools), slices.Concat(out.System, more.System), max(out.Searches, more.Searches)
		}
		return out, nil
	}
}
