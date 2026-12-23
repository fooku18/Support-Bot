package cron

import (
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"
	_ "time/tzdata"
)

var (
	ErrFields       = errors.New("not five cron fields: minute hour day month weekday")
	ErrQuestionMark = errors.New("a question mark instead of *")
	ErrZone         = errors.New("not the IANA name of a time zone")
)

type WrongField struct{ Name, Text string }

func (w WrongField) Error() string {
	return fmt.Sprintf("the %s %q is wrong; it takes %s, and a range goes upwards", w.Name, w.Text, takes[w.Name])
}

var (
	fieldNames = []string{"minute", "hour", "day", "month", "weekday"}
	takes      = map[string]string{
		"minute":  "0-59",
		"hour":    "0-23",
		"day":     "1-31 or L for the last one",
		"month":   "1-12 or JAN-DEC",
		"weekday": "0-7 or SUN-SAT, with #1 to #5 or #L for one week of the month",
	}
)

type Schedule struct {
	minutes, hours, days, months, weekdays uint64
	nth                                    [7]uint64
	lastDay                                bool
	anyDay, anyWeekday                     bool
	zone                                   *time.Location
}

const (
	lastWeek      = 6
	everyHour     = 1<<24 - 1
	daysLookedFor = 3660
)

func Zone(name string) (*time.Location, error) {
	zone, err := time.LoadLocation(name)
	if err != nil || name == "" || name == "Local" {
		return nil, ErrZone
	}
	return zone, nil
}

func Parse(pattern, zone string) (Schedule, error) {
	where, err := Zone(zone)
	if err != nil {
		return Schedule{}, err
	}
	if strings.Contains(pattern, "?") {
		return Schedule{}, ErrQuestionMark
	}
	fields := strings.Fields(pattern)
	if len(fields) != 5 {
		return Schedule{}, ErrFields
	}
	s := Schedule{zone: where, anyDay: fields[2] == "*", anyWeekday: fields[4] == "*"}
	var ok [5]bool
	s.minutes, ok[0] = set(fields[0], 0, 59, nil)
	s.hours, ok[1] = set(fields[1], 0, 23, nil)
	s.days, ok[2] = s.monthDays(fields[2])
	s.months, ok[3] = set(fields[3], 1, 12, monthNames)
	ok[4] = s.weekDays(fields[4])
	if wrong := slices.Index(ok[:], false); wrong >= 0 {
		return Schedule{}, WrongField{fieldNames[wrong], fields[wrong]}
	}
	return s, nil
}

var (
	monthNames = []string{"", "JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"}
	dayNames   = []string{"SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"}
)

func (s *Schedule) monthDays(field string) (uint64, bool) {
	var days uint64
	for part := range strings.SplitSeq(field, ",") {
		if strings.EqualFold(part, "L") {
			s.lastDay = true
			continue
		}
		some, ok := set(part, 1, 31, nil)
		if !ok {
			return 0, false
		}
		days |= some
	}
	return days, true
}

func (s *Schedule) weekDays(field string) bool {
	for part := range strings.SplitSeq(field, ",") {
		day, week, counted := strings.Cut(part, "#")
		some, ok := set(day, 0, 7, dayNames)
		if !ok {
			return false
		}
		if some&(1<<7) != 0 {
			some = some&^(1<<7) | 1
		}
		if !counted {
			s.weekdays |= some
			continue
		}
		n, err := strconv.Atoi(week)
		if strings.EqualFold(week, "L") {
			n, err = lastWeek, nil
		} else if n > 5 {
			return false
		}
		if err != nil || n < 1 {
			return false
		}
		for d := range s.nth {
			if some&(1<<d) != 0 {
				s.nth[d] |= 1 << n
			}
		}
	}
	return true
}

func set(field string, least, most int, names []string) (uint64, bool) {
	var out uint64
	for part := range strings.SplitSeq(field, ",") {
		span, step, stepped := strings.Cut(part, "/")
		every := 1
		if stepped {
			n, ok := number(step, nil)
			if !ok || n < 1 {
				return 0, false
			}
			every = n
		}
		from, to := least, most
		if span != "*" {
			first, last, ranged := strings.Cut(span, "-")
			var ok bool
			if from, ok = number(first, names); !ok {
				return 0, false
			}
			switch {
			case ranged:
				if to, ok = number(last, names); !ok {
					return 0, false
				}
				if to < from && strings.EqualFold(last, "SUN") {
					to = most
				}
			case !stepped:
				to = from
			}
		}
		if from < least || to > most || from > to {
			return 0, false
		}
		for n := from; n <= to; n += every {
			out |= 1 << n
		}
	}
	return out, true
}

func number(text string, names []string) (int, bool) {
	if i := slices.Index(names, strings.ToUpper(text)); i >= 0 && text != "" {
		return i, true
	}
	n, err := strconv.ParseUint(text, 10, 8)
	return int(n), err == nil
}

func (s Schedule) Next(after time.Time) (time.Time, bool) {
	year, month, day := after.In(s.zone).Date()
	for i := range daysLookedFor {
		date := time.Date(year, month, day-1+i, 0, 0, 0, 0, time.UTC)
		if !s.on(date) {
			continue
		}
		if next, ok := s.first(date, after); ok {
			return next, true
		}
	}
	return time.Time{}, false
}

func (s Schedule) on(date time.Time) bool {
	if s.months&(1<<date.Month()) == 0 {
		return false
	}
	tomorrow, inAWeek := date.AddDate(0, 0, 1), date.AddDate(0, 0, 7)
	inMonth := s.days&(1<<date.Day()) != 0 || s.lastDay && tomorrow.Month() != date.Month()
	nth := s.nth[date.Weekday()]
	inWeek := s.weekdays&(1<<date.Weekday()) != 0 || nth&(1<<((date.Day()+6)/7)) != 0 || nth&(1<<lastWeek) != 0 && inAWeek.Month() != date.Month()
	switch {
	case s.anyDay:
		return inWeek
	case s.anyWeekday:
		return inMonth
	}
	return inMonth || inWeek
}

func (s Schedule) first(date, after time.Time) (next time.Time, found bool) {
	for hour := range 24 {
		if s.hours&(1<<hour) == 0 {
			continue
		}
		for minute := range 60 {
			if s.minutes&(1<<minute) == 0 {
				continue
			}
			wall := date.Add(time.Duration(hour)*time.Hour + time.Duration(minute)*time.Minute)
			for _, t := range s.moments(wall) {
				if t.After(after) && (!found || t.Before(next)) {
					next, found = t, true
				}
			}
		}
	}
	return next, found
}

func (s Schedule) moments(wall time.Time) []time.Time {
	offset := func(at time.Time) time.Duration {
		_, seconds := at.In(s.zone).Zone()
		return time.Duration(seconds) * time.Second
	}
	before, later := offset(wall.Add(-24*time.Hour)), offset(wall.Add(24*time.Hour))
	first := wall.Add(-before)
	if before == later {
		return []time.Time{first}
	}
	second := wall.Add(-later)
	shown := func(t time.Time) bool { return t.Add(offset(t)).Equal(wall) }
	switch {
	case shown(first) && shown(second) && s.hours == everyHour:
		return []time.Time{first, second}
	case !shown(first) && shown(second):
		return []time.Time{second}
	}
	return []time.Time{first}
}

func (s Schedule) Closest(after time.Time, runs int) time.Duration {
	var closest time.Duration
	previous, ok := s.Next(after)
	for i := 1; ok && i < runs; i++ {
		var next time.Time
		if next, ok = s.Next(previous); !ok {
			break
		}
		if apart := next.Sub(previous); closest == 0 || apart < closest {
			closest = apart
		}
		previous = next
	}
	return closest
}
