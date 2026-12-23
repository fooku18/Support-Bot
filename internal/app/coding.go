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

	"lumi/internal/coding"
	"lumi/internal/coding/box"
	"lumi/internal/coding/box/docker"
	"lumi/internal/coding/box/kubernetes"
	"lumi/internal/coding/depot"
	"lumi/internal/db"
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

func codingIn(ctx context.Context, s Sandboxes, d *db.DB, keys *secretbox.Box, log *slog.Logger) (*coding.Service, error) {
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
	return coding.New(ctx, coding.Config{
		DB: d, Runtime: runtime, Depot: &depot.Depot{Dir: dir}, Find: findProject, Stage: codingStage, Most: s.most,
		HTTP: &http.Client{Transport: &http.Transport{IdleConnTimeout: time.Minute, MaxIdleConnsPerHost: 8}}, Log: log, Now: time.Now, Sleep: pause,
		Key: func(name string) string { return keys.Derive("sandbox:" + name) },
	}), nil
}

func codingStage(context.Context, run.Run, settings.Channel) (coding.Stage, error) {
	return coding.Nothing, nil
}

func findProject(context.Context, coding.Caller, string) (coding.Repository, error) {
	return coding.Repository{}, coding.ErrUnreadable
}

func offers(all ...run.Offer) run.Offer {
	return func(ctx context.Context, r run.Run, channel settings.Channel) (tool.Offered, error) {
		var out tool.Offered
		for _, one := range all {
			more, err := one(ctx, r, channel)
			if err != nil {
				return tool.Offered{}, err
			}
			out.Tools, out.System = slices.Concat(out.Tools, more.Tools), slices.Concat(out.System, more.System)
		}
		return out, nil
	}
}
