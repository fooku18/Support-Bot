package codemode

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"lumi/internal/spec"
	"lumi/internal/tool"
)

func TestTheClocksOfAZone(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "JSM-24")
	at := func(time, zone, want string) string {
		return fmt.Sprintf("[inZone(%s, '%s'), %s]", time, zone, want)
	}
	pairs := []string{
		at(`'2026-07-01T22:30:05Z'`, "Europe/Berlin", `{ year: 2026, month: 7, day: 2, hour: 0, minute: 30, second: 5, weekday: 'Thursday', iso: '2026-07-02T00:30:05+02:00' }`),
		at(`new Date('2026-12-31T23:30:00Z')`, "Europe/Berlin", `{ year: 2027, month: 1, day: 1, hour: 0, minute: 30, second: 0, weekday: 'Friday', iso: '2027-01-01T00:30:00+01:00' }`),
		at(`Date.parse('2026-03-01T03:00:00Z')`, "America/New_York", `{ year: 2026, month: 2, day: 28, hour: 22, minute: 0, second: 0, weekday: 'Saturday', iso: '2026-02-28T22:00:00-05:00' }`),
	}
	for _, c := range [][3]string{
		{"2026-03-29T00:59:59Z", "Europe/Berlin", "2026-03-29T01:59:59+01:00"},
		{"2026-03-29T01:00:00Z", "Europe/Berlin", "2026-03-29T03:00:00+02:00"},
		{"2026-10-25T00:30:00Z", "Europe/Berlin", "2026-10-25T02:30:00+02:00"},
		{"2026-10-25T01:30:00Z", "Europe/Berlin", "2026-10-25T02:30:00+01:00"},
		{"2026-07-01T22:30:00+02:00", "Asia/Kolkata", "2026-07-02T02:00:00+05:30"},
		{"1969-12-31T23:59:59.999Z", "UTC", "1969-12-31T23:59:59+00:00"},
	} {
		pairs = append(pairs, fmt.Sprintf("[inZone('%s', '%s').iso, '%s']", c[0], c[1], c[2]))
	}
	got := alone(t, unhurried, `return [`+strings.Join(pairs, ",\n")+`].map(([got, want]) => JSON.stringify(got) === JSON.stringify(want) ? '' : JSON.stringify(got)).filter(Boolean)`, nil)
	if string(got.Result) != "[]" {
		t.Errorf("wrong: %s %+v", got.Result, got.wrong())
	}
	for call, want := range map[string]string{
		`inZone(new Date(), 'Europe/Bonn')`: "there is no time zone Europe/Bonn; use an IANA name such as Europe/Berlin",
		`inZone(new Date())`:                "there is no time zone undefined; use an IANA name such as Europe/Berlin",
		`inZone(new Date(), '')`:            "there is no time zone ; use an IANA name such as Europe/Berlin",
		`inZone('yesterday', 'UTC')`:        "inZone needs a Date, an ISO string or milliseconds",
		`inZone(undefined, 'UTC')`:          "inZone needs a Date, an ISO string or milliseconds",
		`inZone(null, 'UTC')`:               "inZone needs a Date, an ISO string or milliseconds",
	} {
		if got := alone(t, unhurried, "return "+call, nil).wrong(); got != (problem{"RangeError", want}) {
			t.Errorf("%s ends with %+v", call, got)
		}
	}
}

func TestTheClocksOfAZoneBetweenReads(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "JSM-6", "JSM-24")
	got := alone(t, unhurried, `
		const hours = {};
		const count = (at) => { const { hour } = inZone(at, 'Europe/Berlin'); hours[hour] = (hours[hour] ?? 0) + 1; };
		const reads = Array.from({ length: 40 }, (_, n) => external_read(n).then(({ data }) => data.forEach(count)));
		for (let i = 0; i < 2000; i++) { count('2026-07-01T10:00:00Z'); await null; }
		await Promise.all(reads);
		return hours;
	`, func(_ context.Context, _, _ string, input json.RawMessage) (tool.Result, error) {
		return tool.Result{Text: fmt.Sprintf(`["2026-07-01T%02d:59:00Z","2026-01-01T22:30:00Z"]`, len(input)+17)}, nil
	})
	if want := `{"12":2000,"20":10,"21":30,"23":40}`; string(got.Result) != want {
		t.Errorf("counted %s (%+v), want %s", got.Result, got.wrong(), want)
	}
}

func TestWhatALocaleWouldChangeIsRefused(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "JSM-25")
	const zones, numbers, order = "inZone(date, 'Europe/Berlin') gives the hour, day and weekday in a time zone", "return numbers as they are, or round them with toFixed", "compare numbers as numbers, and text after toLowerCase()"
	for call, instead := range map[string]string{
		`new Date(0).toLocaleString('de-DE', { timeZone: 'Europe/Berlin' })`:             zones,
		`new Date(0).toLocaleString(undefined, { timeZone: 'Europe/Berlin' })`:           zones,
		`new Date(0).toLocaleDateString('sv-SE')`:                                        zones,
		`new Date(0).toLocaleDateString('en-US', { weekday: 'long' })`:                   zones,
		`new Date(0).toLocaleTimeString([], { hour: '2-digit', hour12: false })`:         zones,
		`new Intl.DateTimeFormat('en-US', { timeZone: 'UTC' }).format(new Date(0))`:      zones,
		`Intl.DateTimeFormat().resolvedOptions().timeZone`:                               zones,
		`(1234.5).toLocaleString('de-DE')`:                                               numbers,
		`(1234.5).toLocaleString(undefined, { maximumFractionDigits: 0 })`:               numbers,
		`12345n.toLocaleString('en-US')`:                                                 numbers,
		`[1234.5, 2].toLocaleString('de-DE')`:                                            numbers,
		`['b10', 'b9'].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))`: order,
		`'a'.localeCompare('ä', 'de')`:                                                   order,
	} {
		if got := alone(t, unhurried, "return "+call, nil); got.wrong().Name != "RangeError" || !strings.Contains(got.wrong().Message, instead) {
			t.Errorf("%s gives %s %+v, want a refusal with %q", call, got.Result, got.wrong(), instead)
		}
	}
	got := alone(t, unhurried, `return [new Date(0).toLocaleString(), new Date(0).toLocaleDateString(), new Date(0).toLocaleTimeString(undefined, undefined), (1234.5).toLocaleString(), 12n.toLocaleString(), [1, 2].toLocaleString(), ['b', 'a'].sort((a, b) => a.localeCompare(b))]`, nil)
	if want := `["01/01/1970, 12:00:00 AM","01/01/1970","12:00:00 AM","1234.5","12","1,2",["a","b"]]`; string(got.Result) != want {
		t.Errorf("without a locale: %s %+v, want %s", got.Result, got.wrong(), want)
	}
}

func TestTheModelKnowsWhatWorksWithZones(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "JSM-25")
	b := newBench(t, says("1"))
	description := b.offer("execute_typescript").Tools[2].Description
	for _, want := range []string{"Dates are in UTC.", "`inZone(date, 'Europe/Berlin')`", "There is no `Intl`"} {
		if !strings.Contains(description, want) {
			t.Errorf("the description lacks %q:\n%s", want, description)
		}
	}
}
