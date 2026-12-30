package ui

import (
	"encoding/json"
	"fmt"
	"maps"
	"reflect"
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
	read := u.Settings.ChangesForMembers
	if v.Session.Admin {
		read = u.Settings.Changes
	}
	list, err := read(v.Context(), most)
	if err != nil {
		return nil, err
	}
	spaces, err := u.Settings.Workspaces(v.Context())
	if err != nil {
		return nil, err
	}
	known := map[string]names{}
	for _, w := range spaces {
		if known[w.TeamID], err = u.names(v, w.TeamID); err != nil {
			return nil, err
		}
		known[w.TeamID][w.TeamID] = shown(w)
	}
	out := make([]change, 0, len(list))
	for _, c := range list {
		detail := map[string]any{}
		if err := json.Unmarshal(c.Detail, &detail); err != nil {
			return nil, err
		}
		one := change{Change: c, Subject: c.Target}
		team, id, inside := strings.Cut(c.Target, "/")
		here := known[team]
		if here != nil && inside {
			one.Subject = here.of(id) + " in " + here.of(team)
		} else if here != nil {
			one.Subject = here.of(team)
		} else if label, ok := detail["label"].(string); ok {
			one.Subject = label
		}
		one.Facts = here.facts(c.Action, detail)
		out = append(out, one)
	}
	return out, nil
}

func (n names) facts(action string, detail map[string]any) []fact {
	if was, now, ok := pair(detail); ok {
		return []fact{{action[strings.LastIndex(action, ".")+1:], n.words(was), n.words(now)}}
	}
	previous, whole := detail["previous"].(map[string]any)
	if whole {
		delete(detail, "previous")
	}
	var out []fact
	for _, name := range slices.Sorted(maps.Keys(detail)) {
		if was, now, ok := pair(detail[name]); ok {
			out = append(out, fact{n.of(name), n.words(was), n.words(now)})
		} else if whole && !reflect.DeepEqual(previous[name], detail[name]) {
			out = append(out, fact{n.of(name), n.words(previous[name]), n.words(detail[name])})
		} else {
			out = append(out, fact{n.of(name), "", n.words(detail[name])})
		}
	}
	return out
}

func pair(value any) (was, now any, ok bool) {
	both, _ := value.(map[string]any)
	was, before := both["from"]
	now, after := both["to"]
	return was, now, before && after && len(both) == 2
}

func (n names) words(value any) string {
	switch v := value.(type) {
	case nil:
		return "nothing"
	case string:
		if v == "" {
			return "nothing"
		}
		return n.of(v)
	case bool:
		return map[bool]string{true: "yes", false: "no"}[v]
	case []any:
		if len(v) == 0 {
			return "nothing"
		}
		all := make([]string, 0, len(v))
		for _, one := range v {
			all = append(all, n.words(one))
		}
		return strings.Join(all, "; ")
	case map[string]any:
		all := make([]string, 0, len(v))
		for _, name := range slices.Sorted(maps.Keys(v)) {
			all = append(all, name+": "+n.words(v[name]))
		}
		return strings.Join(all, ", ")
	}
	return fmt.Sprint(value)
}
