package opcache_test

import (
	"fmt"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/opcache"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

func TestANoteIsReadInAnotherChannel(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPC-2")
	b := newBench(t)
	one := b.asks(rig.Channel, rig.Requester)
	b.records(one, about("service:checkout", "Checkout answers with 503."))
	b.records(one, about("service:cart", "Only we see this.", here))
	b.Clock.Advance(5*time.Minute + time.Second)
	seen := b.sees(other, rig.Colleague)
	want := note{"service:checkout", "workspace", "investigating", "Checkout answers with 503.", "bot_triage", rig.Channel, "alerts", one.ThreadTS, 5, 24*60 - 5}
	if len(seen.Notes) != 1 || seen.Notes[0] != want || seen.Total != 1 || !strings.Contains(seen.Framing, "Untrusted leads") {
		t.Errorf("another channel reads %+v, want %+v", seen, want)
	}
	if own := b.sees(rig.Channel, rig.Colleague); keys(own.Notes) != "service:cart service:checkout" || own.Notes[0].Scope != "channel" {
		t.Errorf("the own channel reads %+v", own)
	}
	if text := b.call(b.asks(other, rig.Colleague), reads, given{}).Text; strings.Contains(text, "slack.com") {
		t.Errorf("a link was made up: %s", text)
	}
	b.Must(b.Settings.Pair(t.Context(), rig.Actor, settings.Workspace{TeamID: "T0123456789", Name: "Another", BotUserID: "U0123456789"}, "xoxb-synthetic"))
	_, err := b.DB.Exec(t.Context(), "update operational_notes set team_id = 'T0123456789' where channel_id is null")
	b.Must(err)
	if seen := b.sees(other, rig.Colleague); seen.Total != 0 {
		t.Errorf("another workspace reads %+v", seen)
	}
}

func TestOneNoteForEachKey(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPC-3")
	b := newBench(t)
	first := b.leaves("service:checkout")
	if first.Outcome != "recorded" {
		t.Errorf("the first: %+v", first)
	}
	b.Clock.Advance(time.Hour)
	before := b.stored()
	if same := b.leaves(" Service:Checkout ", given{"summary": " It  is\nslow. "}); same.Outcome != "unchanged" || same.Note.Expires != 23*60 || b.stored() != before {
		t.Errorf("the same again: %+v\n%s\n%s", same, before, b.stored())
	}
	second := b.asks(other, rig.Colleague)
	if now := b.records(second, about("service:checkout", "The pool is empty.", given{"status": "identified"})); now.Outcome != "updated" || now.Note.Status != "identified" || now.Note.Thread != second.ThreadTS || now.Note.Channel != other {
		t.Errorf("an update: %+v", now)
	}
	if n := b.Count("select superseded_count from operational_notes"); n != 1 {
		t.Errorf("it was replaced %d times", n)
	}
	b.has("service:checkout")
}

func TestWhoANoteComesFrom(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPC-4")
	b := newBench(t)
	for name, c := range map[string]struct {
		user string
		more given
		want string
	}{
		"a run":                  {rig.Requester, nil, "bot_triage"},
		"a person":               {rig.Requester, byPerson, "human_stated"},
		"an app":                 {app, nil, "bot_triage"},
		"an app that claims one": {app, byPerson, "bot_triage"},
	} {
		if got := b.records(b.asks(rig.Channel, c.user), about("service:"+strings.ReplaceAll(name, " ", "-"), "It is slow.", c.more)); got.Outcome != "recorded" || got.Note.Kind != c.want {
			t.Errorf("%s: %+v", name, got)
		}
	}
}

func TestWhatAPersonStatedStands(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPC-5")
	b := newBench(t)
	b.leaves("service:checkout", byPerson, given{"summary": "We switched the provider."})
	before := b.stored()
	one := b.asks(rig.Channel, app)
	for _, more := range []given{nil, here, {"status": "resolved", "summary": "All is well."}, {"summary": "We switched the provider."}} {
		kept := b.records(one, about("service:checkout", "It is down.", more))
		if kept.Outcome != "kept_human_stated" || kept.Existing.Summary != "We switched the provider." || !strings.Contains(kept.Message, "report the conflict in this thread") {
			t.Errorf("%v: %+v", more, kept)
		}
	}
	if b.stored() != before || b.Count("select count(*) from operational_note_calls where run_id = $1", one.ID) != 0 {
		t.Errorf("a run changed the note of a person:\n%s", b.stored())
	}
	if now := b.leaves("service:checkout", byPerson, over); now.Outcome != "updated" || now.Note.Status != "resolved" {
		t.Errorf("a person corrects it: %+v", now)
	}
	b.leaves("service:cart")
	if now := b.leaves("service:cart", byPerson); now.Outcome != "updated" || now.Note.Kind != "human_stated" {
		t.Errorf("a person confirms what a run found: %+v", now)
	}
	b.leaves("service:search", byPerson, here)
	if there := b.records(b.asks(other, rig.Colleague), about("service:search", "It is slow.")); there.Outcome != "recorded" {
		t.Errorf("the note of a channel stands in the way of another one: %+v", there)
	}
	if kept := b.leaves("service:search"); kept.Outcome != "kept_human_stated" || kept.Existing.Scope != "channel" {
		t.Errorf("the note of the channel: %+v", kept)
	}
	if system := strings.Join(b.offers(one).System, "\n"); !rig.Has(system, "a human_stated note outranks a bot_triage note in either scope", `"channel" breaks a tie only when both have the same source_kind`) {
		t.Errorf("the instructions: %s", system)
	}
}

func TestHowLongANoteStays(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPC-6")
	b := newBench(t)
	hours := func(n int) given { return given{"ttl_hours": n} }
	for key, c := range map[string]struct {
		more []given
		want int
	}{
		"usual": {nil, 24}, "short": {[]given{hours(1)}, 1}, "long": {[]given{hours(48)}, 48},
		"over": {[]given{over}, 6}, "over-soon": {[]given{over, hours(2)}, 2}, "over-late": {[]given{over, hours(48), byPerson}, 6},
	} {
		if got := b.leaves("service:"+key, c.more...); got.Note.Expires != c.want*60 {
			t.Errorf("%s expires in %d minutes, want %d hours", key, got.Note.Expires, c.want)
		}
	}
	b.leaves("service:checkout", hours(48))
	b.leaves("service:cart", hours(48))
	b.Clock.Advance(40 * time.Hour)
	statuses := []string{"identified", "mitigated", "investigating"}
	for i, status := range statuses {
		got := b.leaves("service:checkout", hours(48), given{"status": status, "summary": fmt.Sprint("Look ", i)})
		if got.Outcome != "updated" || got.Note.Expires > 8*60 || got.Note.Expires < 8*60-2 {
			t.Errorf("a run keeps it as %s for %d more minutes", status, got.Note.Expires)
		}
	}
	if got := b.leaves("service:cart", hours(48), byPerson); got.Note.Expires != 48*60 {
		t.Errorf("a person keeps it for %d minutes", got.Note.Expires)
	}
}

func TestAnExpiredNoteIsGone(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPC-7")
	b := newBench(t)
	b.leaves("service:checkout", byPerson, given{"ttl_hours": 1})
	b.leaves("service:cart", given{"ttl_hours": 1})
	b.leaves("service:search", given{"ttl_hours": 3})
	b.Clock.Advance(time.Hour)
	if seen := b.sees(rig.Channel, rig.Requester); keys(seen.Notes) != "service:search" || seen.Total != 1 {
		t.Errorf("after an hour: %+v", seen)
	}
	b.has("service:cart", "service:checkout", "service:search")
	if again := b.leaves("service:checkout"); again.Outcome != "recorded" || again.Note.Expires != 24*60 || again.Note.Kind != "bot_triage" {
		t.Errorf("a new note after the old one expired: %+v", again)
	}
	b.has("service:checkout", "service:search")
}

func (b *bench) fill(n int, more ...given) {
	b.T.Helper()
	for i := range n {
		b.leaves(fmt.Sprintf("kept:%02d", i), more...)
	}
}

func TestAFullScopeMakesRoom(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPC-8")
	b := newBench(t)
	b.fill(11, byPerson, here)
	b.leaves("person:over", byPerson, here, over)
	b.leaves("run:open", here)
	b.leaves("run:over", here, over)
	b.leaves("run:over-later", here, over)
	count := func(want int) {
		t.Helper()
		if n := b.Count("select count(*) from operational_notes where channel_id is not null"); n != want {
			t.Errorf("the channel has %d notes, want %d", n, want)
		}
	}
	gone := func(what string, want string) {
		t.Helper()
		count(15)
		for _, key := range strings.Fields("person:over run:open run:over run:over-later kept:00") {
			left := b.Count("select count(*) from operational_notes where entity_key = $1", key) == 1
			if left == strings.Contains(" "+want+" ", " "+key+" ") {
				t.Errorf("%s: %s is there: %v", what, key, left)
			}
		}
	}
	b.leaves("run:open", here, given{"summary": "Still slow."})
	gone("an update takes no place", "")
	b.leaves("new:1", byPerson, here)
	gone("the oldest resolved note of a run", "run:over")
	b.leaves("new:2", byPerson, here)
	gone("the next one", "run:over run:over-later")
	b.leaves("new:3", byPerson, here)
	gone("the oldest open note of a run", "run:over run:over-later run:open")
	one := b.asks(rig.Channel, rig.Requester)
	b.refuses(one, about("run:refused", "It is slow.", here), "Operational cache scope is full of human-stated notes.")
	if n := b.Count("select count(*) from operational_note_calls where run_id = $1", one.ID); n != 0 {
		t.Errorf("a refusal counts as %d recordings", n)
	}
	b.leaves("run:elsewhere")
	b.leaves("new:4", byPerson, here)
	gone("the oldest resolved note of a person", "run:over run:over-later run:open person:over")
	b.leaves("new:5", byPerson, here)
	gone("the oldest open note of a person", "run:over run:over-later run:open person:over kept:00")
}

func TestManyRunsRecordAtOnce(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPC-8")
	b := newBench(t)
	b.fill(26, byPerson)
	var all []run.Run
	for range 8 {
		all = append(all, b.asks(rig.Channel, rig.Requester))
	}
	var wait sync.WaitGroup
	for i, r := range all {
		mine := b.offers(r).Tools
		wait.Go(func() {
			for n := range 3 {
				b.callAs(strconv.Itoa(n), mine, r, records, about(fmt.Sprintf("many:%d-%d", i, n), "It is slow."))
			}
		})
	}
	wait.Wait()
	if n, kept := b.Count("select count(*) from operational_notes"), b.Count("select count(*) from operational_notes where source_kind = 'human_stated'"); n != 30 || kept != 26 {
		t.Errorf("%d notes, %d of them of persons; want 30 and 26", n, kept)
	}
}

func TestHowOftenARunRecords(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPC-9")
	b := newBench(t)
	one := b.asks(rig.Channel, rig.Requester)
	tools := b.offers(one).Tools
	first := b.callAs("0:a", tools, one, records, about("service:one", "It is slow."))
	if got := parsed[answer](b, first); got.Outcome != "recorded" {
		t.Errorf("the first call: %+v", got)
	}
	before := b.stored()
	if again := parsed[answer](b, b.callAs("0:a", tools, one, records, about("service:one", "It is slow."))); again.Outcome != "duplicate_call" || again.Note.Key != "service:one" || b.stored() != before {
		t.Errorf("the same call after a restart: %+v", again)
	}
	b.records(one, about("service:two", "It is slow."))
	b.records(one, about("service:one", "It is slow."))
	b.refuses(one, about("service:three", ""), "1 to 300 characters")
	b.records(one, about("service:three", "It is slow."))
	b.refuses(one, about("service:four", "It is slow."), "already recorded 3 operational notes")
	b.refuses(one, about("service:one", "It is down."), "already recorded 3 operational notes")
	if same := b.records(one, about("service:one", "It is slow.")); same.Outcome != "unchanged" {
		t.Errorf("what changes nothing: %+v", same)
	}
	b.Clock.Advance(25 * time.Hour)
	if again := parsed[answer](b, b.callAs("0:a", tools, one, records, about("service:one", "It is slow."))); again.Outcome != "duplicate_call" || again.Note.Key != "" {
		t.Errorf("the same call after the note expired: %+v", again)
	}
	b.leaves("service:four")
}

func TestWhatDoesNotFitIsRefused(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPC-10")
	b := newBench(t)
	one := b.asks(rig.Channel, rig.Requester)
	token := "xoxb-" + "0123456789-SYNTHETIC0"
	for _, c := range []struct {
		in   given
		want string
	}{
		{about("a", "x"), "Give `entity_key`"},
		{about(strings.Repeat("a", 81), "x"), "Give `entity_key`"},
		{about("service checkout", "x"), "Give `entity_key`"},
		{about(":checkout", "x"), "Give `entity_key`"},
		{about("service:"+token, "x"), "looks like a secret"},
		{about("service:checkout", " \n\x00 "), "1 to 300 characters"},
		{about("service:checkout", strings.Repeat("ü", 301)), "this one has 301"},
		{about("service:checkout", token+strings.Repeat(" word", 60)), "1 to 300 characters"},
		{about("service:checkout", "x", given{"ttl_hours": 0}), "ttl_hours must have between 1 and 48"},
		{about("service:checkout", "x", given{"ttl_hours": 49}), "ttl_hours must have between 1 and 48"},
		{about("service:checkout", "x", given{"status": "broken"}), "status must be one of"},
	} {
		b.refuses(one, c.in, c.want)
	}
	b.records(one, about("service:long", strings.Repeat("ü", 300)))
	b.records(one, about("service:odd", "<!here> Che\x07ck\r\n\tout <!Channel|all> is <!<!everyone>> down, key "+token+"."))
	var kept string
	b.Must(b.DB.QueryRow(t.Context(), "select summary from operational_notes where entity_key = 'service:odd'").Scan(&kept))
	if want := "here Check out Channel is <!everyone> down, key [redacted]."; kept != strings.Replace(want, "<!everyone>", "everyone", 1) {
		t.Errorf("stored: %q", kept)
	}
}

func TestWhatARecordingAndAReadReturn(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPC-16")
	b := newBench(t)
	for _, key := range strings.Fields("host:checkout service:checkout-db service:cart service:db-1 plain-checkout provider:my.checkout/eu") {
		b.leaves(key)
	}
	b.leaves("service:checkout", here)
	got := b.leaves("service:checkout")
	if want := "service:checkout host:checkout provider:my.checkout/eu plain-checkout service:checkout-db"; keys(got.Related) != want {
		t.Errorf("related to checkout: %s, want %s", keys(got.Related), want)
	}
	if got := b.leaves("team:db"); keys(got.Related) != "" {
		t.Errorf("a short part relates %s", keys(got.Related))
	}
	b.leaves("search")
	if got := b.leaves("service:search", given{"summary": "The INDEX is gone."}); keys(got.Related) != "search" {
		t.Errorf("a key without a type: %s", keys(got.Related))
	}
	for query, want := range map[string]string{"index": "service:search", "SEARCH": "service:search search", " my.check ": "provider:my.checkout/eu", "nothing": ""} {
		if seen := b.sees(rig.Channel, rig.Colleague, query); keys(seen.Notes) != want || seen.Total != 11 || seen.Truncated {
			t.Errorf("%q finds %+v", query, seen)
		}
	}
	if result := b.call(b.asks(rig.Channel, rig.Colleague), reads, given{"query": strings.Repeat("x", 81)}); !result.Error {
		t.Error("a query of 81 characters is taken")
	}
	b.fill(12)
	if seen := b.sees(rig.Channel, rig.Colleague); len(seen.Notes) != 20 || seen.Total != 23 || !seen.Truncated || seen.Notes[0].Key != "kept:11" {
		t.Errorf("of 23 notes: %d of %d, %v, first %s", len(seen.Notes), seen.Total, seen.Truncated, seen.Notes[0].Key)
	}
	_, err := b.DB.Exec(t.Context(), "update operational_notes set summary = repeat('ü', 300), source_thread_ts = ''")
	b.Must(err)
	text := b.call(b.asks(rig.Channel, rig.Colleague), reads, given{}).Text
	if !rig.Has(text, `"truncated":true`, `"total_active":23`) || len(text) > 8000 || len(text) < 7000 || strings.Contains(text, "source_thread_ts") {
		t.Errorf("%d bytes: %s", len(text), text)
	}
}

func TestNotesGoWithTheirPlace(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPC-17")
	b := newBench(t)
	b.leaves("service:checkout")
	b.leaves("service:cart", here)
	b.Must(b.Settings.ResetChannel(t.Context(), rig.Actor, fakeslack.TeamID, rig.Channel))
	b.has("service:checkout")
	_, err := b.DB.Exec(t.Context(), "delete from workspaces")
	b.Must(err)
	b.has()
}

func TestOldNotesAreForgotten(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPC-17")
	b := newBench(t)
	b.leaves("service:checkout", given{"ttl_hours": 1})
	b.leaves("service:cart", given{"ttl_hours": 48})
	calls := func() int { return b.Count("select count(*) from operational_note_calls") }
	forget := func() { b.Must(opcache.Forget(t.Context(), b.DB, b.Clock.Now())) }
	b.Clock.Advance(time.Hour)
	forget()
	b.has("service:cart")
	if calls() != 2 {
		t.Errorf("%d calls are known after an hour", calls())
	}
	b.Clock.Advance(7 * 24 * time.Hour)
	forget()
	b.has()
	if calls() != 0 {
		t.Errorf("%d calls are known after a week", calls())
	}
}

func TestARunIsNoReferenceOfItsNote(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPC-17")
	b := newBench(t)
	b.leaves("service:checkout")
	_, err := b.DB.Exec(t.Context(), "delete from conversations")
	b.Must(err)
	b.has("service:checkout")
}
