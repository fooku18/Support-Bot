package optimizely

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync"
	"unicode"

	"lumi/internal/rest"
	"lumi/internal/settings"
	"lumi/internal/tool"
)

const (
	mostProjects       = 10
	longestProject     = 64
	longestDescription = 200
)

type client struct{ *rest.Client }

type project struct {
	Name         string   `json:"project"`
	ID           string   `json:"projectId"`
	Description  string   `json:"description,omitempty"`
	Environments []string `json:"environments"`
}

type memory struct {
	mu    sync.Mutex
	known map[string]snapshot
}

type snapshot struct {
	version  int
	projects []project
}

func (m *memory) last(c settings.Connection) []project {
	m.mu.Lock()
	defer m.mu.Unlock()
	if s := m.known[c.ID]; s.version == c.Version {
		return s.projects
	}
	return nil
}

func (m *memory) look(ctx context.Context, c settings.Connection, api client) ([]project, error) {
	projects, err := api.projects(ctx)
	if err != nil {
		return nil, err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.known == nil {
		m.known = map[string]snapshot{}
	}
	m.known[c.ID] = snapshot{c.Version, projects}
	return projects, nil
}

func (m *memory) of(ctx context.Context, c settings.Connection, api client) ([]project, error) {
	if known := m.last(c); known != nil {
		return known, nil
	}
	return m.look(ctx, c, api)
}

func (m *memory) check(ctx context.Context, c settings.Connection, api client) error {
	projects, err := m.look(ctx, c, api)
	if status := rest.Status(err); status == http.StatusUnauthorized || status == http.StatusForbidden {
		return tool.Refused("%s", err)
	}
	if err == nil && len(projects) == 0 {
		return tool.Refused("The token can read no active Optimizely project with feature flags.")
	}
	return err
}

func oneLine(text string, longest int) string {
	text = strings.Join(strings.FieldsFunc(text, func(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) }), " ")
	if r := []rune(text); len(r) > longest {
		return strings.TrimSpace(string(r[:longest-1])) + "…"
	}
	return text
}

func (c client) projects(ctx context.Context) ([]project, error) {
	var listed []struct {
		ID                        scalar
		Name, Description, Status string
		IsFlagsEnabled            bool `json:"is_flags_enabled"`
	}
	if err := c.Get(ctx, "/v2/projects", url.Values{"per_page": {"100"}}, &listed); err != nil {
		return nil, err
	}
	var all []project
	for _, p := range listed {
		if p.Status == "active" && p.IsFlagsEnabled && p.ID.text() != "" {
			all = append(all, project{Name: cmp.Or(oneLine(p.Name, longestProject), p.ID.text()), ID: p.ID.text(), Description: oneLine(p.Description, longestDescription)})
		}
	}
	slices.SortFunc(all, func(a, b project) int { return cmp.Or(strings.Compare(a.Name, b.Name), strings.Compare(a.ID, b.ID)) })
	out := []project{}
	for _, p := range all {
		if len(out) == mostProjects {
			break
		}
		var environments struct {
			Items []struct {
				Key      string
				Archived bool
			}
		}
		err := c.Get(ctx, rest.Path("/flags/v1/projects/%s/environments", p.ID), nil, &environments)
		if status := rest.Status(err); status == http.StatusForbidden || status == http.StatusNotFound {
			continue
		}
		if err != nil {
			return nil, err
		}
		for _, e := range environments.Items {
			if !e.Archived {
				p.Environments = append(p.Environments, e.Key)
			}
		}
		if len(p.Environments) > 0 {
			out = append(out, p)
		}
	}
	return out, nil
}

func listing(projects []project) string {
	var out []string
	for _, p := range projects {
		out = append(out, p.Name+" ("+p.ID+")")
	}
	return strings.Join(out, ", ")
}

func note(projects []project) string {
	if len(projects) == 0 {
		return ""
	}
	var out []string
	for _, p := range projects {
		about := ""
		if p.Description != "" {
			about = p.Description + "; "
		}
		out = append(out, fmt.Sprintf("%s (%s; %senvironments %s)", p.Name, p.ID, about, strings.Join(p.Environments, ", ")))
	}
	text := " Projects: " + strings.Join(out, "; ") + "."
	if len(projects) > 1 {
		text += " Name the project when it is not obvious."
	}
	return text
}

func choose(projects []project, given string) (project, error) {
	if len(projects) == 0 {
		return project{}, errors.New("the token can read no active Optimizely project with feature flags")
	}
	given = strings.TrimSpace(given)
	if given == "" {
		if len(projects) == 1 {
			return projects[0], nil
		}
		return project{}, fmt.Errorf("name the project: %s", listing(projects))
	}
	var named []project
	for _, p := range projects {
		if p.ID == given {
			return p, nil
		}
		if strings.EqualFold(p.Name, given) {
			named = append(named, p)
		}
	}
	switch len(named) {
	case 0:
		return project{}, fmt.Errorf("project %s is not available; use one of: %s", given, listing(projects))
	case 1:
		return named[0], nil
	}
	return project{}, fmt.Errorf("project %s names more than one project; use its ID: %s", given, listing(projects))
}
