package cloudflare

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"

	"lumi/internal/rest"
)

const (
	pageSize  = 50
	mostPages = 20
	mostShown = 50
)

type options struct {
	AccountID string
	Zones     []string
}

type service struct {
	options
	api *rest.Client

	mu    sync.Mutex
	zones zones
}

type zone struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Status string `json:"status"`
	Plan   struct {
		Name string `json:"name"`
	} `json:"plan"`
}

type zones []zone

func (z zones) named(name string) (zone, bool) {
	i := slices.IndexFunc(z, func(one zone) bool { return one.Name == name })
	if i < 0 {
		return zone{}, false
	}
	return z[i], true
}

func (z zones) has(id string) bool {
	return slices.ContainsFunc(z, func(one zone) bool { return one.ID == id })
}

func (s *service) refresh(ctx context.Context) (zones, error) {
	all := zones{}
	for page := 1; page <= mostPages; page++ {
		query := url.Values{"page": {strconv.Itoa(page)}, "per_page": {strconv.Itoa(pageSize)}, "order": {"name"}}
		if s.AccountID != "" {
			query.Set("account.id", s.AccountID)
		}
		found, err := s.fetch(ctx, "/zones", query)
		if err != nil {
			return nil, err
		}
		var some []zone
		if json.Unmarshal(found.Result, &some) != nil || some == nil {
			return nil, fmt.Errorf("%s gave a list of zones that cannot be read", s.api.Service)
		}
		all = append(all, some...)
		if len(some) < pageSize {
			break
		}
	}
	if len(s.Zones) > 0 {
		all = slices.DeleteFunc(all, func(z zone) bool { return !slices.Contains(s.Zones, z.Name) })
	}
	slices.SortFunc(all, func(a, b zone) int { return cmp.Compare(a.Name, b.Name) })
	s.mu.Lock()
	defer s.mu.Unlock()
	s.zones = all
	return all, nil
}

func (s *service) held() zones {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.zones
}

func (s *service) own(ctx context.Context) (zones, error) {
	if held := s.held(); held != nil {
		return held, nil
	}
	return s.refresh(ctx)
}

func (s *service) reach() string {
	held := s.held()
	list := []string{}
	for _, z := range held[:min(len(held), mostShown)] {
		list = append(list, z.Name+" = "+z.ID)
	}
	text := "\n\nZone IDs: " + strings.Join(list, ", ") + "."
	if held == nil {
		text = "\n\nZone IDs: cloudflare_get lists them with the path /zones."
	} else if more := len(held) - mostShown; more > 0 {
		text += fmt.Sprintf(" cloudflare_get lists the %d others with the path /zones.", more)
	}
	if s.AccountID != "" {
		return text + "\nAccount ID: " + s.AccountID + "."
	}
	return text + "\nNo account is configured: only zone-level data can be read."
}
