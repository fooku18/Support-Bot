package opsgenie

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"

	"lumi/internal/rest"
	"lumi/internal/tool"
)

const (
	mostCandidates = 5
	routingNote    = "Routing rules apply in order and the first match wins, so who is paged depends on the alert's priority and the time; enabled alert policies can re-route or change alerts before routing. On-call entries are Opsgenie logins: name people, never @-mention or page them."
)

type team struct{ ID, Name, Description string }

type schedule struct {
	Parent struct {
		ID, Name string
		Enabled  *bool
	} `json:"_parent"`
	OnCallParticipants []struct{ Name, Type string }
}

type recipient struct{ Type, ID, Name, Username string }

type escalation struct {
	ID, Name  string
	OwnerTeam struct{ ID string }
	Rules     []struct {
		Condition, NotifyType string
		Delay                 struct {
			TimeAmount *float64
			TimeUnit   string
		}
		Recipient recipient
	}
}

type integration struct{ Name, TeamID string }

type policy struct {
	Name    string
	Enabled bool
	Order   float64
}

type account struct {
	integrations []integration
	teams        []team
	escalations  []escalation
	schedules    []schedule
}

type match struct {
	name      string
	team      *team
	schedules []schedule
}

func (m match) is(other match) bool {
	if m.team == nil || other.team == nil {
		return m.team == other.team && m.schedules[0].Parent.ID == other.schedules[0].Parent.ID
	}
	return m.team.ID == other.team.ID
}

func onCallTime(given string, now time.Time) (time.Time, error) {
	if given == "" {
		return time.Time{}, nil
	}
	at, err := time.Parse(time.RFC3339, given)
	if err != nil {
		at, err = time.Parse("2006-01-02T15:04Z07:00", given)
	}
	if err != nil {
		return at, errors.New("at must be an ISO 8601 time with a zone, such as Z")
	}
	if at.Before(now.Add(-time.Minute)) || at.After(now.AddDate(0, 0, daysAhead)) {
		return at, fmt.Errorf("at must be from now to %d days ahead; past on-call is not available", daysAhead)
	}
	return at.UTC(), nil
}

func (c client) account(ctx context.Context, at time.Time) (a account, err error) {
	if a.integrations, err = read[[]integration](ctx, c, "/v2/integrations", nil); err != nil {
		return a, err
	}
	if a.teams, err = read[[]team](ctx, c, "/v2/teams", nil); err != nil {
		return a, err
	}
	if a.escalations, err = read[[]escalation](ctx, c, "/v2/escalations", nil); err != nil {
		return a, err
	}
	when := url.Values{"flat": {"false"}}
	if !at.IsZero() {
		when.Set("date", at.Format("2006-01-02T15:04:05.000Z"))
	}
	a.schedules, err = read[[]schedule](ctx, c, "/v2/schedules/on-calls", when)
	return a, err
}

func (a account) team(id string) *team {
	if i := slices.IndexFunc(a.teams, func(t team) bool { return t.ID == id }); i >= 0 && id != "" {
		return &a.teams[i]
	}
	return nil
}

func (a account) owner(s schedule) *team {
	var owner *team
	for _, e := range a.escalations {
		uses := false
		for _, r := range e.Rules {
			uses = uses || r.Recipient.Type == "schedule" && r.Recipient.ID == s.Parent.ID
		}
		its := a.team(e.OwnerTeam.ID)
		if !uses || its == nil {
			continue
		}
		if owner != nil && owner.ID != its.ID {
			return nil
		}
		owner = its
	}
	return owner
}

var handle = regexp.MustCompile(`(?i)^@?opsgenie-`)

func (a account) find(target string) (via string, found []match) {
	wanted := strings.ToLower(strings.TrimSpace(handle.ReplaceAllString(strings.TrimSpace(target), "")))
	same := func(name string) bool { return strings.ToLower(name) == wanted }
	contains := func(name string) bool { return wanted != "" && strings.Contains(strings.ToLower(name), wanted) }
	add := func(t *team, s ...schedule) {
		m := match{team: t, schedules: s}
		if t != nil {
			m.name = "team " + short(t.Name, longestName)
		} else {
			m.name = "schedule " + short(s[0].Parent.Name, longestName)
		}
		if i := slices.IndexFunc(found, func(f match) bool { return f.is(m) }); i >= 0 {
			found[i].schedules = append(found[i].schedules, s...)
			return
		}
		found = append(found, m)
	}
	byIntegration := func(fits func(string) bool) {
		for _, i := range a.integrations {
			if t := a.team(i.TeamID); t != nil && fits(i.Name) {
				add(t)
			}
		}
	}
	byTeam := func(fits func(team) bool) {
		for i := range a.teams {
			if fits(a.teams[i]) {
				add(&a.teams[i])
			}
		}
	}
	bySchedule := func(fits func(string) bool) {
		for _, s := range a.schedules {
			if fits(s.Parent.Name) {
				add(a.owner(s), s)
			}
		}
	}
	if byIntegration(same); len(found) > 0 {
		return "integration " + wanted, found
	}
	if byTeam(func(t team) bool { return same(t.Name) }); len(found) > 0 {
		return "team", found
	}
	if bySchedule(same); len(found) > 0 {
		return "schedule", found
	}
	byIntegration(contains)
	byTeam(func(t team) bool { return contains(t.Name) || contains(t.Description) })
	bySchedule(contains)
	return "search", found
}

type unresolved struct {
	Target     string   `json:"target"`
	Resolved   *string  `json:"resolved"`
	Candidates []string `json:"candidates"`
	Note       string   `json:"note"`
}

type answer struct {
	Target      string    `json:"target"`
	Resolved    string    `json:"resolved"`
	At          string    `json:"at"`
	Truncated   string    `json:"truncated,omitempty"`
	Teams       []routed  `json:"teams,omitempty"`
	NotFollowed []string  `json:"notFollowed,omitempty"`
	OnCall      []serving `json:"onCall"`
	Note        string    `json:"note"`
}

type serving struct {
	Schedule string   `json:"schedule"`
	Enabled  *bool    `json:"enabled"`
	OnCall   []string `json:"onCall"`
}

func (s schedule) serving() serving {
	out := serving{Schedule: short(s.Parent.Name, longestName), Enabled: s.Parent.Enabled, OnCall: []string{}}
	for _, p := range s.OnCallParticipants {
		name := short(p.Name, longestName)
		if p.Type != "" && p.Type != "user" {
			name = p.Type + " " + name
		}
		out.OnCall = append(out.OnCall, name)
	}
	return out
}

func (c client) route(ctx context.Context, target string, at time.Time) (tool.Result, error) {
	a, err := c.account(ctx, at)
	if err != nil {
		return tool.Result{}, err
	}
	via, found := a.find(target)
	if len(found) != 1 {
		return tool.JSON(candidates(target, found))
	}
	out := answer{Target: target, At: "now", OnCall: []serving{}, Note: routingNote}
	if !at.IsZero() {
		out.At = at.Format(time.RFC3339)
	}
	involved := map[string]bool{}
	for _, s := range found[0].schedules {
		involved[s.Parent.ID] = true
	}
	if first := found[0].team; first == nil {
		out.Resolved = found[0].name + " (no single owning team found)"
	} else {
		out.Resolved = found[0].name + " (by " + via + ")"
		if err := c.follow(ctx, a, first, &out, involved); err != nil {
			return tool.Result{}, err
		}
	}
	for _, s := range a.schedules {
		if involved[s.Parent.ID] {
			delete(involved, s.Parent.ID)
			out.OnCall = append(out.OnCall, s.serving())
		}
	}
	return tool.FitLists(func(note string, keep func(int) int) any {
		less := out
		less.Truncated = note
		less.NotFollowed = out.NotFollowed[:keep(len(out.NotFollowed))]
		less.OnCall = out.OnCall[:keep(len(out.OnCall))]
		less.Teams = out.Teams[:keep(len(out.Teams))]
		return less
	})
}

func candidates(target string, found []match) unresolved {
	out := unresolved{Target: target, Candidates: []string{}, Note: "No Opsgenie integration, team or schedule matches. Use the @opsgenie-… handle of a Datadog monitor, or a team or schedule name."}
	if len(found) == 0 {
		return out
	}
	for _, m := range found {
		out.Candidates = append(out.Candidates, m.name)
	}
	slices.Sort(out.Candidates)
	out.Candidates = out.Candidates[:min(len(found), mostCandidates)]
	out.Note = fmt.Sprintf("%d matches; nothing was resolved. Call again with one of these names.", len(found))
	return out
}

func (c client) follow(ctx context.Context, a account, first *team, out *answer, involved map[string]bool) error {
	entry, next, err := c.team(ctx, a, *first, involved)
	if err != nil {
		return err
	}
	out.Teams = append(out.Teams, entry)
	next = slices.DeleteFunc(next, func(t *team) bool { return t == first })
	if len(next) == 0 {
		return nil
	}
	for _, t := range next[1:] {
		out.NotFollowed = append(out.NotFollowed, short(t.Name, longestName))
	}
	entry, _, err = c.team(ctx, a, *next[0], involved)
	entry.FollowedFrom = short(first.Name, longestName)
	out.Teams = append(out.Teams, entry)
	return err
}

type routed struct {
	Team          string       `json:"team"`
	FollowedFrom  string       `json:"followedFrom,omitempty"`
	Description   string       `json:"description,omitempty"`
	RoutingRules  []routedRule `json:"routingRules"`
	Escalations   []escalated  `json:"escalations"`
	AlertPolicies []string     `json:"enabledAlertPolicies"`
}

type routedRule struct {
	Name            string `json:"name"`
	Default         bool   `json:"default"`
	When            string `json:"when"`
	TimeRestriction string `json:"timeRestriction,omitempty"`
	Notifies        string `json:"notifies"`
}

type escalated struct {
	Name  string `json:"name"`
	Steps []step `json:"steps"`
}

type step struct {
	DelayMinutes *float64 `json:"delayMinutes"`
	Condition    string   `json:"condition"`
	NotifyType   string   `json:"notifyType"`
	Recipient    target   `json:"recipient"`
}

type target struct {
	Type string `json:"type"`
	Name string `json:"name"`
}

func (c client) team(ctx context.Context, a account, t team, involved map[string]bool) (routed, []*team, error) {
	out := routed{Team: short(t.Name, longestName), Description: short(t.Description, longestName), RoutingRules: []routedRule{}, Escalations: []escalated{}, AlertPolicies: []string{}}
	rules, err := read[[]rule](ctx, c, rest.Path("/v2/teams/%s/routing-rules", t.ID), nil)
	if err != nil {
		return out, nil, err
	}
	policies, err := read[[]policy](ctx, c, "/v2/policies/alert", url.Values{"teamId": {t.ID}})
	if err != nil {
		return out, nil, err
	}
	slices.SortStableFunc(policies, func(a, b policy) int { return cmp.Compare(a.Order, b.Order) })
	for _, p := range policies {
		if p.Enabled {
			out.AlertPolicies = append(out.AlertPolicies, short(p.Name, longestName))
		}
	}
	slices.SortStableFunc(rules, func(a, b rule) int { return cmp.Compare(a.Order, b.Order) })
	used := map[string]bool{}
	var next []*team
	for _, r := range rules {
		out.RoutingRules = append(out.RoutingRules, r.words())
		if r.Notify.Type == "schedule" {
			involved[r.Notify.ID] = true
		}
		i := slices.IndexFunc(a.escalations, func(e escalation) bool { return r.Notify.Type == "escalation" && e.ID == r.Notify.ID })
		if i < 0 || used[r.Notify.ID] {
			continue
		}
		used[r.Notify.ID] = true
		one := escalated{Name: short(a.escalations[i].Name, longestName), Steps: []step{}}
		for _, s := range a.escalations[i].Rules {
			one.Steps = append(one.Steps, step{minutes(s.Delay.TimeAmount, s.Delay.TimeUnit), s.Condition, s.NotifyType, target{s.Recipient.Type, short(cmp.Or(s.Recipient.Name, s.Recipient.Username), longestName)}})
			if s.Recipient.Type == "schedule" {
				involved[s.Recipient.ID] = true
			}
			if t := a.team(s.Recipient.ID); s.Recipient.Type == "team" && t != nil && !slices.Contains(next, t) {
				next = append(next, t)
			}
		}
		out.Escalations = append(out.Escalations, one)
	}
	return out, next, nil
}

func minutes(amount *float64, unit string) *float64 {
	each, known := map[string]float64{"": 1, "minutes": 1, "hours": 60, "days": 24 * 60}[unit]
	if amount == nil || !known {
		return nil
	}
	all := *amount * each
	return &all
}
