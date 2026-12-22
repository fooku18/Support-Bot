package ui

import (
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"

	"lumi/internal/settings"
)

const shownChanges = 200

func (u *UI) addAudit() {
	u.link(everywhere, member, "Audit log", "/audit", "audit")
	u.on("GET /audit", member, u.audit)
}

type change struct {
	settings.Change
	Subject string
	Facts   []fact
}

type fact struct{ Name, Was, Now string }

func (u *UI) audit(v *visit) error {
	list, err := u.changes(v, shownChanges)
	if err != nil {
		return err
	}
	return v.show("audit", page{Title: "Audit log", Sub: fmt.Sprintf("The latest %d changes, newest first.", shownChanges), Data: list})
}

func (u *UI) changes(v *visit, most int) ([]change, error) {
	list, err := u.Settings.Changes(v.Context(), most)
	if err != nil {
		return nil, err
	}
	spaces, err := u.Settings.Workspaces(v.Context())
	if err != nil {
		return nil, err
	}
	workspace, channel := map[string]string{}, map[string]func(string) string{}
	for _, w := range spaces {
		workspace[w.TeamID] = shown(w)
		if channel[w.TeamID], err = u.channelNames(v, w.TeamID); err != nil {
			return nil, err
		}
	}
	out := make([]change, 0, len(list))
	for _, c := range list {
		detail := map[string]any{}
		if err := json.Unmarshal(c.Detail, &detail); err != nil {
			return nil, err
		}
		one := change{Change: c, Subject: c.Target}
		team, id, inside := strings.Cut(c.Target, "/")
		if name := workspace[team]; name != "" && inside {
			one.Subject = channel[team](id) + " in " + name
		} else if name != "" {
			one.Subject = name
		} else if label, ok := detail["label"].(string); ok {
			one.Subject = label
		}
		for _, name := range slices.Sorted(maps.Keys(detail)) {
			one.Facts = append(one.Facts, factOf(name, detail[name]))
		}
		out = append(out, one)
	}
	return out, nil
}

func factOf(name string, value any) fact {
	if pair, ok := value.(map[string]any); ok && len(pair) == 2 {
		was, before := pair["from"]
		now, after := pair["to"]
		if before && after {
			return fact{name, words(was), words(now)}
		}
	}
	return fact{name, "", words(value)}
}

func words(value any) string {
	switch v := value.(type) {
	case nil:
		return "nothing"
	case string:
		if v == "" {
			return "nothing"
		}
		return v
	case bool:
		return map[bool]string{true: "yes", false: "no"}[v]
	case []any:
		if len(v) == 0 {
			return "nothing"
		}
		all := make([]string, 0, len(v))
		for _, one := range v {
			all = append(all, words(one))
		}
		return strings.Join(all, ", ")
	case map[string]any:
		all := make([]string, 0, len(v))
		for _, name := range slices.Sorted(maps.Keys(v)) {
			all = append(all, name+": "+words(v[name]))
		}
		return strings.Join(all, ", ")
	}
	return fmt.Sprint(value)
}
