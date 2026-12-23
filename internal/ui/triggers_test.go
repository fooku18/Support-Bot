package ui

import (
	"context"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

func (s *site) failing(broken string) {
	s.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method == broken {
			return &fakeslack.Fault{Error: "missing_scope"}
		}
		return nil
	})
}

func (s *site) planned(kind, name, instructions string) settings.Trigger {
	s.T.Helper()
	cron, zone := "0 9 1 1 *", "Asia/Tokyo"
	t, err := s.Settings.AddTrigger(s.T.Context(), settings.SlackMember(team, rig.Requester), team, rig.Channel, kind,
		settings.TriggerEdit{Name: &name, Instructions: &instructions, Cron: &cron, Zone: &zone})
	s.Must(err)
	return t
}

func (s *site) note(text string) {
	s.T.Helper()
	s.Must(s.DB.Tx(s.T.Context(), func(tx pgx.Tx) error {
		_, err := settings.Remember(s.T.Context(), tx, settings.NoteChange{Team: team, Channel: rig.Channel, User: rig.Requester, Thread: "1", Source: "1", Text: text})
		return err
	}))
}

func (s *site) triggers(kind string) []settings.Trigger {
	s.T.Helper()
	all, err := s.Settings.Triggers(s.T.Context(), team, rig.Channel, kind)
	s.Must(err)
	return all
}

func TestTheSchedulesOfAChannel(t *testing.T) {
	spec.Covers(t, "UIX-43", "UIX-45", "UIX-49")
	s := open(t)
	b := s.signedIn(boss)
	p := b.open(alerts + "/schedules")
	has(t, "the empty page", p.text(), "None yet.", "Add a schedule")
	has(t, "the settings of the channel", b.open(alerts+"/settings").Body, `href="`+alerts+`/schedules"`, `href="`+alerts+`/webhooks"`)

	given := []string{"name", "Alerts", "instructions", "1. List them.\n2. Be brief.", "cron", "0 9 1 1 *", "timezone", "Asia/Tokyo", "creator", rig.Requester}
	refused := func(field, value, why string) {
		t.Helper()
		p := b.submit(b.open(alerts+"/schedules/new"), "Add schedule", append(given, field, value)...)
		has(t, "the page", p.text(), why)
		_, shown, err := p.form("Add schedule")
		s.Must(err)
		if p.Status != http.StatusBadRequest || len(s.triggers(settings.Schedule)) != 0 {
			t.Errorf("%s = %q answers %d", field, value, p.Status)
		}
		for i := 0; i < len(given); i += 2 {
			want := strings.ReplaceAll(given[i+1], "\n", "\r\n")
			if given[i] == field {
				want = value
			}
			if shown.Get(given[i]) != want {
				t.Errorf("%s comes back as %q", given[i], shown.Get(given[i]))
			}
		}
	}
	refused("cron", "every day", "Give the schedule as five cron fields: minute hour day month weekday.")
	refused("creator", "somebody", "Enter the Slack user ID (U…) it runs as.")
	refused("creator", rig.Outsider, rig.Outsider+" is not a member of this channel.")

	p = b.submit(b.open(alerts+"/schedules/new"), "Add schedule", given...)
	one := s.triggers(settings.Schedule)[0]
	if p.Path != alerts+"/schedules/"+one.ID || one.Instructions != "1. List them.\n2. Be brief." || one.Creator != rig.Requester || s.latest().Actor != boss {
		t.Fatalf("%s shows the stored %+v by %s", p.Path, one, s.latest().Actor)
	}
	next := regexp.MustCompile(`Next run: [A-Z][a-z]{2} 1 Jan 20\d\d, 09:00 \(Asia/Tokyo\)`)
	for what, page := range map[string]string{"the schedule": p.text(), "the list": b.shown(alerts + "/schedules")} {
		has(t, what, page, "Alerts", "On", "Runs as requester ("+rig.Requester+")")
		if !next.MatchString(page) {
			t.Errorf("%s does not say when it runs next: %s", what, page)
		}
	}

	p = b.submit(p, "Save changes", "name", "Open alerts", "timezone", "UTC")
	if one = s.triggers(settings.Schedule)[0]; one.Name != "Open alerts" || one.Zone != "UTC" || one.Creator != rig.Requester {
		t.Errorf("stored %+v", one)
	}
	has(t, "the page", p.text(), "Saved. The next run uses it.", "Open alerts")
	has(t, "the page", b.submit(p, "Save changes").text(), "Nothing was changed.")

	p = b.submit(p, "Run now")
	has(t, "the page", p.text(), "It runs now.", "Next run: now.")
	if c := s.latest(); c.Action != "schedule.run" || c.Actor != boss {
		t.Errorf("recorded %+v", c)
	}
	p = b.submit(p, "Turn off")
	has(t, "the page", p.text(), "Next run: once it is turned on.")
	lacks(t, "a schedule that is off", p.Body, "/run")
	if p := b.send(http.MethodPost, alerts+"/schedules/"+one.ID+"/run", nil); p.Status != http.StatusConflict || !strings.Contains(p.text(), "Turn the schedule and its channel on to run it.") {
		t.Errorf("running it while it is off: %d %s", p.Status, p.text())
	}
	p = b.submit(p, "Turn on")
	if !s.triggers(settings.Schedule)[0].Enabled || !next.MatchString(strings.ReplaceAll(p.text(), "UTC", "Asia/Tokyo")) {
		t.Errorf("turned on the page says %s", p.text())
	}
	s.Must(s.Settings.TurnOff(t.Context(), "test", team, rig.Channel))
	page := b.open(alerts + "/schedules/" + one.ID)
	has(t, "in a channel that is off the page", page.text(), "Next run: once the assistant answers in this channel.")
	lacks(t, "in a channel that is off the page", page.Body, "/run")

	s.failing("users.info")
	s.Clock.Advance(2 * time.Hour)
	has(t, "without the names of Slack the list", b.shown(alerts+"/schedules"), "Runs as "+rig.Requester)
	p = b.submit(page, "Delete schedule")
	if len(s.triggers(settings.Schedule)) != 0 || p.Path != alerts+"/schedules" {
		t.Errorf("after deleting the page is %s", p.Path)
	}
	has(t, "the page", p.text(), "Schedule deleted.", "None yet.")
}

func TestTheAddressOfANewWebhook(t *testing.T) {
	spec.Covers(t, "UIX-46", "HOK-4")
	s := open(t)
	b := s.signedIn(boss)
	p := b.submit(b.open(alerts+"/webhooks/new"), "Add webhook", "name", "Builds", "instructions", "Name the job.", "creator", rig.Colleague)
	one := s.triggers(settings.Webhook)[0]
	address := regexp.MustCompile(`<code class="secret">` + regexp.QuoteMeta(s.server.URL+settings.HookPath+one.ID) + `\.([A-Za-z0-9_-]{43})</code>`).FindStringSubmatch(p.Body)
	if address == nil {
		t.Fatalf("no address is shown: %s", p.Body)
	}
	has(t, "the page", p.text(), "Copy the URL now. It is not shown again.", "Builds", "Runs as colleague ("+rig.Colleague+")")
	lacks(t, "the page of a webhook", p.Body, `name="cron"`, "Next run", "Run now")
	if _, err := settings.Hook(t.Context(), s.DB, one.ID, address[1]); err != nil {
		t.Errorf("the address does not work: %v", err)
	}
	b.crawl(func(p page_) { lacks(t, p.Path, p.Body, address[1]) })
	lacks(t, "the log", s.log.String(), address[1])
	p = b.submit(b.open(alerts+"/webhooks/"+one.ID), "Save changes", "instructions", "Name the jobs.")
	lacks(t, "the page after a change", p.Body, address[1])
	if _, err := settings.Hook(t.Context(), s.DB, one.ID, address[1]); err != nil {
		t.Errorf("after a change the address does not work: %v", err)
	}
	if p := b.open(alerts + "/schedules/" + one.ID); p.Status != http.StatusNotFound {
		t.Errorf("the webhook is among the schedules: %d", p.Status)
	}
}

func TestAWebhookWhoseAddressNobodySaw(t *testing.T) {
	spec.Covers(t, "UIX-52")
	s := open(t)
	b := s.signedIn(boss)
	action, form, err := b.open(alerts + "/webhooks/new").form("Add webhook")
	s.Must(err)
	for name, value := range map[string]string{"name": "Builds", "instructions": "Name the job.", "creator": rig.Colleague} {
		form.Set(name, value)
	}
	removed := func(when string) {
		t.Helper()
		last := s.latest()
		for wait := time.Now().Add(10 * time.Second); last.Action != "webhook.delete" && time.Now().Before(wait); last = s.latest() {
			time.Sleep(20 * time.Millisecond)
		}
		if left := s.triggers(settings.Webhook); len(left) != 0 || last.Action != "webhook.delete" || last.Actor != boss {
			t.Errorf("%s there are %+v, and the last change is %s by %s", when, left, last.Action, last.Actor)
		}
	}

	asked, answer := make(chan struct{}, 1), make(chan struct{})
	s.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method == "users.info" {
			asked <- struct{}{}
			<-answer
		}
		return nil
	})
	ctx, leave := context.WithCancel(t.Context())
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.server.URL+action, strings.NewReader(form.Encode()))
	s.Must(err)
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	go func() {
		<-asked
		leave()
	}()
	if _, err := b.http.Do(req); err == nil {
		t.Error("the browser got an answer")
	}
	removed("after the browser left")
	close(answer)

	_, err = s.DB.Exec(t.Context(), "alter table skills rename to elsewhere")
	s.Must(err)
	if p := b.send(http.MethodPost, action, form); p.Status != http.StatusInternalServerError {
		t.Errorf("without a page the answer is %d %s", p.Status, p.text())
	}
	removed("without a page")
}

func TestMembersOfAChannelChangeItsSchedulesAndWebhooks(t *testing.T) {
	spec.Covers(t, "UIX-44", "UIX-51")
	s := open(t)
	b := s.colleague()
	p := b.open(alerts + "/schedules/new")
	lacks(t, "the form of a member", p.Body, `name="creator"`)
	_, form, err := p.form("Add schedule")
	s.Must(err)
	for name, value := range map[string]string{"name": "Mine", "instructions": "List them.", "cron": "0 9 * * *", "timezone": "UTC", "creator": rig.Requester} {
		form.Set(name, value)
	}
	b.send(http.MethodPost, alerts+"/schedules", form)
	mine := s.triggers(settings.Schedule)[0]
	if c := s.latest(); mine.Creator != rig.Colleague || c.Actor != "sso:colleague@example.com" {
		t.Errorf("it runs as %s and is recorded for %s", mine.Creator, c.Actor)
	}
	theirs, hook := s.planned(settings.Schedule, "Theirs", "Look."), s.planned(settings.Webhook, "Builds", "Name the job.")
	b.submit(b.open(alerts+"/schedules/"+theirs.ID), "Save changes", "name", "Renamed")
	if now := s.triggers(settings.Schedule)[1]; now.Name != "Renamed" || now.Creator != rig.Requester {
		t.Errorf("after another name: %+v", now)
	}
	has(t, "the form", b.shown(alerts+"/schedules/"+theirs.ID), "When you change them, it runs as you from then on.")
	b.submit(b.open(alerts+"/schedules/"+theirs.ID), "Save changes", "instructions", "Look twice.")
	if now := s.triggers(settings.Schedule)[1]; now.Creator != rig.Colleague {
		t.Errorf("after other instructions: %+v", now)
	}

	if p := b.open(base + "/channels/C0E2EC0009/schedules/new"); p.Status != http.StatusNotFound {
		t.Errorf("the form for a channel without settings answers %d", p.Status)
	}

	withPassword, chief := s.signedIn(worker), s.signedIn(boss)
	before := s.latest().ID
	refused := func(what string, b *browser, status int, why string) {
		t.Helper()
		for kind, id := range map[string]string{"schedules": mine.ID, "webhooks": hook.ID} {
			why := "Only members of this channel can change its " + kind + ". " + why
			list, one := b.open(alerts+"/"+kind), b.open(alerts+"/"+kind+"/"+id)
			has(t, what, list.text(), why)
			has(t, what, one.text(), why)
			lacks(t, what, list.Body+one.Body, "/new", "<button>Save", "Turn on", "Delete", "Run now")
			has(t, what, one.Body, "</textarea>", "Runs as ")
			if p := b.open(alerts + "/" + kind + "/new"); p.Status != status {
				t.Errorf("%s: the form for a new one answers %d", what, p.Status)
			}
			paths := []string{"", "/" + id, "/" + id + "/enabled", "/" + id + "/delete"}
			if kind == "schedules" {
				paths = append(paths, "/"+id+"/run")
			}
			for _, path := range paths {
				if p := b.send(http.MethodPost, alerts+"/"+kind+path, form); p.Status != status || !strings.Contains(p.text(), why) {
					t.Errorf("%s: %s%s answers %d %s", what, kind, path, p.Status, p.text())
				}
			}
		}
		if now := s.latest(); now.ID != before {
			t.Errorf("%s changed something: %+v", what, now)
		}
	}
	const noAccount = "No Slack account in this workspace has your e-mail address."
	edited := b.open(alerts + "/schedules/" + mine.ID)
	s.Slack.SetMembers(rig.Channel, fakeslack.BotUser, rig.Requester)
	refused("somebody who left", b, http.StatusForbidden, "You are not in it.")
	refused("a password account", withPassword, http.StatusForbidden, "Your account has a password and no e-mail address")
	s.Slack.AddUser(fakeslack.User{ID: rig.Colleague, Name: "colleague"})
	refused("somebody without an account in Slack", b, http.StatusForbidden, noAccount)
	s.Slack.AddUser(fakeslack.User{Name: "nobody", Email: "colleague@example.com"})
	refused("somebody for whom Slack leaves the ID out", b, http.StatusForbidden, noAccount)
	s.Slack.AddUser(fakeslack.User{Name: "nobody"})
	s.failing("users.lookupByEmail")
	refused("while Slack finds nobody", b, http.StatusBadGateway, "Slack does not say whether you are one (missing_scope). Try again later.")
	s.Slack.AddUser(fakeslack.User{ID: rig.Colleague, Name: "colleague", Email: "colleague@example.com"})
	s.failing("conversations.members")
	has(t, "turning it off", b.submit(edited, "Turn off").text(), "Slack does not say whether you are one (missing_scope). Try again later.")
	p = b.submit(edited, "Save changes", "name", "Typed", "cron", "0 7 * * *")
	has(t, "saving it", p.text(), "Slack does not say whether you are one (missing_scope). Try again later.")
	_, shown, err := p.form("Save changes")
	s.Must(err)
	if p.Status != http.StatusBadGateway || shown.Get("name") != "Typed" || shown.Get("cron") != "0 7 * * *" {
		t.Errorf("a save while Slack fails answers %d with %v", p.Status, shown)
	}
	p = chief.submit(chief.open(alerts+"/webhooks/new"), "Add webhook", "name", "Typed", "instructions", "x", "creator", rig.Requester)
	has(t, "the page", p.text(), "Slack does not say whether "+rig.Requester+" is in this channel (missing_scope). Try again later.")
	if _, shown, err := p.form("Add webhook"); err != nil || p.Status != http.StatusBadGateway || shown.Get("name") != "Typed" || shown.Get("creator") != rig.Requester {
		t.Errorf("an administrator while Slack fails reads %d with %v %v", p.Status, shown, err)
	}
	if now := s.latest(); now.ID != before {
		t.Errorf("while Slack failed something changed: %+v", now)
	}
}

func TestASaveOfAScheduleThatAColleagueOvertook(t *testing.T) {
	spec.Covers(t, "UIX-47", "SCH-7")
	s := open(t)
	one := s.planned(settings.Schedule, "Alerts", "List them.")
	b := s.signedIn(boss)
	stale := b.open(alerts + "/schedules/" + one.ID)
	theirs, zone := "Theirs.", "UTC"
	_, err := s.Settings.EditTrigger(t.Context(), settings.SlackMember(team, rig.Colleague), team, rig.Channel, one.ID, settings.TriggerEdit{Instructions: &theirs, Zone: &zone})
	s.Must(err)
	for given, kept := range map[string]string{"List them.": "Theirs.", "Mine.": "Mine."} {
		p := b.submit(stale, "Save changes", "name", "Renamed", "instructions", given)
		_, shown, err := p.form("Save changes")
		s.Must(err)
		has(t, "the page", p.text(), "This schedule changed in the meantime. Look at it again before you save.")
		if p.Status != http.StatusConflict || shown.Get("instructions") != kept || shown.Get("name") != "Alerts" || shown.Get("timezone") != "UTC" {
			t.Errorf("with the instructions %q: %d %v", given, p.Status, shown)
		}
		if now := s.triggers(settings.Schedule)[0]; now.Name != "Alerts" || now.Instructions != "Theirs." || now.Creator != rig.Colleague {
			t.Errorf("stored %+v", now)
		}
		if kept == "Mine." {
			b.submit(p, "Turn off")
			if p = b.submit(p, "Save changes"); p.Status != http.StatusOK || s.triggers(settings.Schedule)[0].Instructions != "Mine." {
				t.Errorf("after a look: %d %s", p.Status, p.text())
			}
			_, err = s.Settings.EditTrigger(t.Context(), settings.SlackMember(team, rig.Colleague), team, rig.Channel, one.ID, settings.TriggerEdit{Instructions: &theirs})
			s.Must(err)
		}
	}
	member := s.colleague()
	old := member.open(alerts + "/schedules/" + one.ID)
	theirs = "Theirs again."
	_, err = s.Settings.EditTrigger(t.Context(), settings.SlackMember(team, rig.Requester), team, rig.Channel, one.ID, settings.TriggerEdit{Instructions: &theirs})
	s.Must(err)
	s.failing("conversations.members")
	refused := member.submit(old, "Save changes", "name", "Typed", "instructions", "Typed too.")
	s.Slack.SetFault(nil)
	_, shown, err := refused.form("Save changes")
	s.Must(err)
	if refused.Status != http.StatusBadGateway || shown.Get("name") != "Typed" || shown.Get("instructions") != "Typed too." {
		t.Errorf("overtaken while Slack fails: %d %v", refused.Status, shown)
	}
	again := member.submit(refused, "Save changes")
	_, shown, err = again.form("Save changes")
	s.Must(err)
	if now := s.triggers(settings.Schedule)[0]; again.Status != http.StatusConflict || now.Instructions != theirs || shown.Get("name") != "Alerts" || shown.Get("instructions") != "Typed too." {
		t.Errorf("the next save answers %d with %v and stores %+v", again.Status, shown, now)
	}

	_, err = s.Settings.DeleteTrigger(t.Context(), settings.SlackMember(team, rig.Colleague), team, rig.Channel, one.ID)
	s.Must(err)
	if p := b.submit(stale, "Save changes"); p.Status != http.StatusNotFound {
		t.Errorf("a schedule that is gone: %d", p.Status)
	}
}

func TestTheNotesOfAChannel(t *testing.T) {
	spec.Covers(t, "UIX-48", "UIX-49", "UIX-53")
	s := open(t)
	b := s.colleague()
	has(t, "the empty page", b.shown(alerts+"/notes"), "No notes.")
	s.note("The runbook is\n<b>here</b>.")
	s.note("Second.")
	for who, b := range map[string]*browser{"a member of the channel": b, "an administrator": s.signedIn(boss)} {
		p := b.open(alerts + "/notes")
		has(t, who, p.text(), "The runbook is <b>here</b>. #1 · confirmed 20", "Second. #2 · confirmed 20", "by requester ("+rig.Requester+")")
		has(t, who, p.Body, "The runbook is\n&lt;b&gt;here")
		if _, _, err := p.form("Delete"); err == nil {
			t.Errorf("%s deletes a note on the page", who)
		}
	}
	unread := func(who string, b *browser, why string) {
		t.Helper()
		all := b.shown(alerts + "/notes")
		has(t, who, all, "Only members of this channel can read its notes. "+why)
		lacks(t, who, all, "runbook", "Second.", "No notes.", "confirmed")
	}
	unread("a password account", s.signedIn(worker), "Your account has a password and no e-mail address")
	s.failing("conversations.members")
	unread("while Slack fails", b, "Slack does not say whether you are one (missing_scope).")
	s.Slack.SetFault(nil)
	s.Slack.SetMembers(rig.Channel, fakeslack.BotUser, rig.Requester)
	unread("somebody who left", b, "You are not in it.")
}
