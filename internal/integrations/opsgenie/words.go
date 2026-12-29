package opsgenie

import (
	"cmp"
	"fmt"
	"slices"
	"strings"
)

type rule struct {
	Name      string
	IsDefault bool
	Order     float64
	Timezone  string
	Criteria  struct {
		Type       string
		Conditions []condition
	}
	TimeRestriction struct {
		Type         string
		Restriction  span
		Restrictions []span
	}
	Notify struct{ Type, ID, Name string }
}

type condition struct {
	Field, Key, Operation, ExpectedValue string
	Not                                  bool
	Order                                float64
}

type span struct {
	StartDay, EndDay                     string
	StartHour, StartMin, EndHour, EndMin int
}

func (r rule) words() routedRule {
	notifies := "no one"
	if r.Notify.Type != "" && r.Notify.Type != "none" {
		notifies = r.Notify.Type + " " + short(cmp.Or(r.Notify.Name, r.Notify.ID), longestName)
	}
	return routedRule{short(r.Name, longestName), r.IsDefault, r.when(), r.hours(), notifies}
}

func (r rule) when() string {
	if r.Criteria.Type == "match-all" || len(r.Criteria.Conditions) == 0 {
		return "every alert"
	}
	slices.SortStableFunc(r.Criteria.Conditions, func(a, b condition) int { return cmp.Compare(a.Order, b.Order) })
	var all []string
	for _, c := range r.Criteria.Conditions {
		all = append(all, c.words())
	}
	if r.Criteria.Type == "match-any-condition" {
		return strings.Join(all, " or ")
	}
	return strings.Join(all, " and ")
}

func (c condition) words() string {
	field := c.Field
	if c.Key != "" {
		field += "[" + c.Key + "]"
	}
	words := []string{field}
	if c.Not {
		words = append(words, "not")
	}
	words = append(words, strings.ReplaceAll(c.Operation, "-", " "))
	if c.ExpectedValue != "" {
		words = append(words, short(c.ExpectedValue, longestName))
	}
	return strings.Join(words, " ")
}

func (r rule) hours() string {
	t := r.TimeRestriction
	var text string
	switch t.Type {
	case "":
		return ""
	case "time-of-day":
		text = fmt.Sprintf("every day %02d:%02d to %02d:%02d", t.Restriction.StartHour, t.Restriction.StartMin, t.Restriction.EndHour, t.Restriction.EndMin)
	case "weekday-and-time-of-day":
		var all []string
		for _, s := range t.Restrictions {
			all = append(all, fmt.Sprintf("%s %02d:%02d to %s %02d:%02d", s.StartDay, s.StartHour, s.StartMin, s.EndDay, s.EndHour, s.EndMin))
		}
		text = strings.Join(all, ", ")
	default:
		text = t.Type
	}
	if r.Timezone != "" {
		text += " (" + r.Timezone + ")"
	}
	return text
}
