package ui

import (
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"testing"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

const library = base + "/skills"

func (s *site) skill(channel, slug string, more ...func(*settings.SkillDraft)) settings.Skill {
	s.T.Helper()
	d := settings.SkillDraft{Slug: slug, Description: "How to " + slug + ".", Instructions: "Look.\nThen " + slug + ".", Enabled: true}
	for _, change := range more {
		change(&d)
	}
	k, err := s.Settings.AddSkill(s.T.Context(), "test", team, channel, d)
	s.Must(err)
	return k
}

func forAll(d *settings.SkillDraft) { d.Everywhere = true }

func (s *site) library() map[string]settings.Skill {
	s.T.Helper()
	all, err := s.Settings.Skills(s.T.Context(), team)
	s.Must(err)
	out := map[string]settings.Skill{}
	for _, k := range all {
		out[k.Slug] = k
	}
	return out
}

func (s *site) colleague() *browser {
	s.T.Helper()
	s.Slack.AddUser(fakeslack.User{ID: rig.Colleague, Name: "colleague", Email: "colleague@example.com"})
	b := s.visitor()
	if p := b.signInWithProvider(colleague()); p.Status != http.StatusOK {
		s.T.Fatalf("the colleague is not signed in: %d", p.Status)
	}
	return b
}

func TestTheLibraryOfSkills(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SKL-10", "SKL-17", "UIX-40")
	s := open(t)
	chief, b := s.signedIn(boss), s.signedIn(worker)
	has(t, "the empty library", chief.shown(library), "No skill yet.")
	p := chief.submit(chief.open(library+"/new"), "Create skill", "slug", "On Call", "description", "Who is on call", "instructions", "1. <b>Look</b>\n2. Tell", "scope", "all")
	if p.Status != http.StatusBadRequest {
		t.Fatalf("a slug with a blank: %d", p.Status)
	}
	_, shown, err := p.form("Create skill")
	s.Must(err)
	has(t, "the page", p.text(), "A slug has 1 to 64 lowercase letters, digits or hyphens")
	if shown.Get("slug") != "On Call" || shown.Get("instructions") != "1. <b>Look</b>\r\n2. Tell" || shown.Get("scope") != "all" || shown.Get("enabled") != "true" {
		t.Errorf("the form comes back with %v", shown)
	}
	p = chief.submit(p, "Create skill", "slug", "on-call", "scope", "selected")
	k := s.library()["on-call"]
	if p.Path != library+"/"+k.ID || k.Description != "Who is on call" || k.Instructions != "1. <b>Look</b>\n2. Tell" || k.Everywhere || !k.Enabled || k.ChannelID != "" {
		t.Fatalf("%s shows the stored %+v", p.Path, k)
	}
	has(t, "the page", p.text(), "Skill created. Now choose it on the tools page of a channel.", "Used by 0 channels")
	s.skill("", "triage", forAll)
	s.skill(rig.Channel, "own", func(d *settings.SkillDraft) { d.Enabled = false })

	for who, b := range map[string]*browser{boss: chief, worker: b} {
		has(t, "the library for "+who, b.shown(library), "on-call 0 channels Who is on call", "own #alerts only How to own.", "triage All channels How to triage.")
		has(t, "the skill for "+who, b.shown(library+"/"+k.ID), "1. <b>Look</b> 2. Tell")
	}
	p = b.open(library + "/" + k.ID)
	has(t, "the page of a member", p.text(), "Only administrators change the skills of the library.")
	lacks(t, "the page of a member", p.Body, "<button>Save", "Delete skill")
	lacks(t, "the library of a member", b.shown(library), "New skill")

	for _, text := range []string{strings.Repeat("🚨", settings.LongestSkill), strings.Repeat("🔥", settings.LongestSkill)} {
		if p := chief.submit(chief.open(library+"/"+k.ID), "Save changes", "instructions", text); p.Status != http.StatusOK || s.library()["on-call"].Instructions != text {
			t.Fatalf("the longest text: %d", p.Status)
		}
	}
	p = chief.submit(chief.open(library+"/"+k.ID), "Save changes", "enabled", "")
	has(t, "the page", p.text(), "Saved. New answers use it.")
	if s.library()["on-call"].Enabled {
		t.Error("the skill is still on")
	}
	has(t, "the page", chief.submit(p, "Save changes").text(), "Nothing was changed.")
	p = chief.submit(p, "Delete skill")
	if _, there := s.library()["on-call"]; there || p.Path != library {
		t.Errorf("after deleting the page is %s", p.Path)
	}
	has(t, "the audit log", b.shown("/audit"), "skill.delete "+k.ID+" in E2E", "skill.create triage in E2E")
}

func TestTheSkillsOfAChannel(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SKL-2", "SKL-12")
	s := open(t)
	b := s.colleague()
	p := b.follow(b.send(http.MethodGet, alerts+"/skills/new", nil))
	has(t, "the tools page", b.open(alerts+"/tools").Body, `href="`+alerts+`/skills/new"`)
	has(t, "the form", p.text(), "This skill belongs to #alerts.")
	lacks(t, "the form", p.Body, `name="scope"`)
	p = b.submit(p, "Create skill", "slug", "triage", "description", "For alerts", "instructions", "Look.")
	k := s.library()["triage"]
	if p.Path != alerts+"/skills/"+k.ID || k.ChannelID != rig.Channel || k.Everywhere {
		t.Fatalf("%s shows the stored %+v: %s", p.Path, k, p.text())
	}
	if c := s.latest(); c.Actor != "sso:colleague@example.com" || c.Action != "skill.create" {
		t.Errorf("recorded %+v", c)
	}
	has(t, "the tools page", b.shown(alerts+"/tools"), "Only in this channel triage For alerts")
	b.submit(p, "Save changes", "instructions", "Look twice.", "enabled", "")
	if now := s.library()["triage"]; now.Instructions != "Look twice." || now.Enabled {
		t.Errorf("stored %+v", now)
	}
	p = b.submit(b.open(alerts+"/skills/"+k.ID), "Delete skill")
	if len(s.library()) != 0 || p.Path != alerts+"/tools" {
		t.Errorf("after deleting the page is %s and the skills are %v", p.Path, s.library())
	}
}

func TestWhoWritesTheSkillsOfAChannel(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SKL-12", "UIX-51")
	s := open(t)
	k := s.skill(rig.Channel, "triage")
	const other = "C0E2EC0002"
	s.Slack.AddChannel(fakeslack.Channel{ID: other, Name: "other", Members: []string{fakeslack.BotUser, rig.Colleague}})
	s.Must(rig.TurnOn(t.Context(), s.Settings, other, "other"))
	b := s.colleague()
	form := url.Values{"slug": {"mine"}, "description": {"Mine."}, "instructions": {"Mine."}, "enabled": {"true"}, "revision": {"1"}}
	refused := func(what string, b *browser, status int, why string) {
		t.Helper()
		p := b.open(alerts + "/skills/" + k.ID)
		has(t, what, p.text(), "Only members of this channel can change its skills. "+why)
		has(t, what, p.Body, "Then triage.")
		lacks(t, what, p.Body, "<button>Save", "Delete skill")
		if p := b.open(alerts + "/skills/new"); p.Status != status {
			t.Errorf("%s: the new form answers %d", what, p.Status)
		}
		for _, path := range []string{"/skills", "/skills/" + k.ID, "/skills/" + k.ID + "/delete"} {
			if p := b.send(http.MethodPost, alerts+path, form); p.Status != status || !strings.Contains(p.text(), why) {
				t.Errorf("%s: %s answers %d %s", what, path, p.Status, p.text())
			}
		}
	}
	if p := b.open(alerts + "/skills/" + k.ID); !strings.Contains(p.Body, "<button>Save") {
		t.Errorf("a member of the channel reads %s", p.text())
	}
	s.Slack.SetMembers(rig.Channel, fakeslack.BotUser, rig.Requester)
	refused("somebody who left", b, http.StatusForbidden, "You are not in it.")
	refused("a password account", s.signedIn(worker), http.StatusForbidden, "Your account has a password and no e-mail address")
	s.Slack.AddUser(fakeslack.User{ID: rig.Colleague, Name: "colleague"})
	refused("somebody without an account", b, http.StatusForbidden, "No Slack account in this workspace has your e-mail address.")
	s.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method == "users.lookupByEmail" {
			return &fakeslack.Fault{Error: "missing_scope"}
		}
		return nil
	})
	refused("while Slack fails", b, http.StatusBadGateway, "Slack does not say whether you are one (missing_scope). Try again later.")
	s.Slack.SetFault(nil)

	b = s.colleague()
	s.Slack.SetMembers(rig.Channel, fakeslack.BotUser, rig.Colleague)
	edited, created := b.open(alerts+"/skills/"+k.ID), b.open(alerts+"/skills/new")
	s.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method == "conversations.members" {
			return &fakeslack.Fault{Error: "fatal_error"}
		}
		return nil
	})
	for button, p := range map[string]page_{
		"Save changes": b.submit(edited, "Save changes", "slug", "typed", "instructions", "Typed."),
		"Create skill": b.submit(created, "Create skill", "slug", "typed", "description", "Typed.", "instructions", "Typed."),
	} {
		has(t, button, p.text(), "Slack does not say whether you are one (fatal_error). Try again later.")
		_, shown, err := p.form(button)
		s.Must(err)
		if p.Status != http.StatusBadGateway || shown.Get("slug") != "typed" || shown.Get("instructions") != "Typed." {
			t.Errorf("%s while Slack fails answers %d with %v", button, p.Status, shown)
		}
	}
	s.Slack.SetFault(nil)

	for _, path := range []string{"/channels/" + other + "/skills/" + k.ID, "/channels/" + other + "/skills/" + k.ID + "/delete"} {
		if p := b.send(http.MethodPost, base+path, form); p.Status != http.StatusNotFound {
			t.Errorf("a skill of another channel at %s: %d", path, p.Status)
		}
	}
	shared := s.skill("", "shared")
	if p := b.send(http.MethodPost, base+"/channels/"+other+"/skills/"+shared.ID, form); p.Status != http.StatusNotFound {
		t.Errorf("a skill of the library as one of a channel: %d", p.Status)
	}
	if all := s.library(); len(all) != 2 || all["triage"].Revision != 1 || all["shared"].Revision != 1 {
		t.Errorf("stored are %+v", all)
	}
	chief := s.signedIn(boss)
	if p := chief.submit(chief.open(alerts+"/skills/"+k.ID), "Save changes", "instructions", "Theirs."); p.Status != http.StatusOK || s.library()["triage"].Instructions != "Theirs." {
		t.Errorf("an administrator outside the channel: %d", p.Status)
	}
}

func (s *site) chosen() []string {
	s.T.Helper()
	out := []string{}
	for _, k := range s.library() {
		if slices.Contains(k.ChosenBy, rig.Channel) {
			out = append(out, k.Slug)
		}
	}
	slices.Sort(out)
	return out
}

func TestChoosingSkillsForAChannel(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SKL-11")
	s := open(t)
	b := s.signedIn(worker)
	has(t, "without skills the page", b.shown(alerts+"/tools"), "The workspace has no skill to choose.")
	one, two := s.skill("", "one"), s.skill("", "two")
	s.skill("", "general", forAll)
	s.skill("", "paused", func(d *settings.SkillDraft) { d.Enabled = false })
	stale := b.open(alerts + "/tools")
	has(t, "the page", stale.text(), "In all channels general How to general.", "From the workspace one How to one. two How to two. Save skills")
	lacks(t, "the page", stale.text(), "paused")
	p := b.submit(stale, "Save skills", one.ID, "true")
	has(t, "the page", p.text(), "Saved. New answers use it.")
	b.submit(stale, "Save skills", two.ID, "true")
	if got := s.chosen(); !slices.Equal(got, []string{"one", "two"}) {
		t.Errorf("after a colleague chose another one: %q", got)
	}
	if c := s.latest(); c.Actor != worker || c.Action != "skill.assign" {
		t.Errorf("recorded %+v", c)
	}
	_, err := s.Settings.SaveSkill(t.Context(), "test", team, one.ID, 1, func(d *settings.SkillDraft) { d.Enabled = false })
	s.Must(err)
	p = b.open(alerts + "/tools")
	has(t, "the page", p.text(), "one Off How to one.")
	b.submit(p, "Save skills", two.ID, "")
	if got := s.chosen(); !slices.Equal(got, []string{"one"}) {
		t.Errorf("with a skill that is off: %q", got)
	}
	p = b.open(alerts + "/tools")
	s.Must(s.Settings.DeleteSkill(t.Context(), "test", team, two.ID, 1))
	p = b.submit(p, "Save skills", two.ID, "true")
	if p.Status != http.StatusBadRequest || !strings.Contains(p.text(), "It may have been deleted meanwhile.") {
		t.Errorf("a skill that is gone: %d %s", p.Status, p.text())
	}
	has(t, "the skill", b.shown(library+"/"+one.ID), "Used by 1 channel #alerts")
}

func TestASkillThatAColleagueOvertook(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SKL-13")
	s := open(t)
	chief := s.signedIn(boss)
	k := s.skill("", "triage")
	stale := chief.open(library + "/" + k.ID)
	_, err := s.Settings.SaveSkill(t.Context(), "test", team, k.ID, 1, func(d *settings.SkillDraft) { d.Description, d.Instructions = "Theirs.", "Theirs." })
	s.Must(err)
	for given, kept := range map[string]string{"": "Theirs.", "Mine.": "Mine."} {
		values := []string{"slug", "mine"}
		if given != "" {
			values = append(values, "instructions", given)
		}
		p := chief.submit(stale, "Save changes", values...)
		_, shown, err := p.form("Save changes")
		s.Must(err)
		if p.Status != http.StatusConflict || shown.Get("slug") != "triage" || shown.Get("description") != "Theirs." || shown.Get("instructions") != kept || shown.Get("revision") != "2" {
			t.Errorf("with the instructions %q the page shows %d %v", given, p.Status, shown)
		}
		has(t, "the page", p.text(), "This skill changed in the meantime. Look at it again first.")
	}
	if p := chief.submit(stale, "Delete skill"); p.Status != http.StatusConflict || s.library()["triage"].Instructions != "Theirs." {
		t.Errorf("deleting what a colleague changed: %d", p.Status)
	}
}

func TestTheAPIForSkills(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SKL-15")
	s := open(t)
	c := s.script()
	status, out := c.call("POST", api+"/skills", `{"slug":"triage","description":"For alerts","instructions":"Look."}`)
	one, _ := at(out, "skill").(map[string]any)
	id, _ := one["id"].(string)
	if status != http.StatusCreated || !strings.HasPrefix(id, "sk-") || len(id) != 19 || one["updatedAt"].(float64) < 1e12 {
		t.Fatalf("creating answers %d %v", status, out)
	}
	delete(one, "updatedAt")
	same(t, "the skill", one, `{"id":"`+id+`","teamId":"T0E2E00001","channelId":null,"slug":"triage","description":"For alerts","instructions":"Look.","scope":"selected_channels","enabled":true,"revision":1}`)
	own := at(c.must("POST", api+"/skills", `{"channelId":"`+rig.Channel+`","slug":"own","description":"Own","instructions":"Own.","scope":"selected_channels","enabled":false}`), "skill")
	if at(own, "channelId") != rig.Channel || at(own, "enabled") != false {
		t.Errorf("the skill of the channel is %v", own)
	}
	c.must("POST", api+"/skills", `{"slug":"general","description":"G","instructions":"G.","scope":"all_channels"}`)

	const chosen = api + "/channels/" + rig.Channel + "/skills"
	view := c.must("GET", chosen, "")
	fingerprint, _ := view["fingerprint"].(string)
	if fingerprint == "" || len(view["skillIds"].([]any)) != 0 || at(view["owned"].([]any)[0], "slug") != "own" || at(view["inherited"].([]any)[0], "slug") != "general" || at(view["selectable"].([]any)[0], "id") != id {
		t.Errorf("the channel has %v", view)
	}
	choose := func(fingerprint string, ids ...string) (int, map[string]any) {
		return c.call("PUT", chosen, `{"skillIds":["`+strings.Join(ids, `","`)+`"],"fingerprint":"`+fingerprint+`"}`)
	}
	if status, view = choose(fingerprint, id); status != http.StatusOK || view["changed"] != true || !slices.Equal(s.chosen(), []string{"triage"}) {
		t.Errorf("choosing: %d %v", status, view)
	}
	if status, again := choose(view["fingerprint"].(string), id); status != http.StatusOK || again["changed"] != false {
		t.Errorf("choosing the same: %d %v", status, again)
	}
	paused := s.skill("", "paused", func(d *settings.SkillDraft) { d.Enabled = false })
	if offered := c.must("GET", chosen, "")["selectable"].([]any); len(offered) != 1 || at(offered[0], "id") != id {
		t.Errorf("a skill that nobody can choose now is offered: %v", offered)
	}
	s.Must(s.Settings.DeleteSkill(t.Context(), "test", team, paused.ID, 1))
	c.must("PUT", chosen, `{"skillIds":[],"fingerprint":"`+view["fingerprint"].(string)+`"}`)
	if got := s.chosen(); len(got) != 0 {
		t.Errorf("after choosing none: %q", got)
	}

	now := at(c.must("PATCH", api+"/skills/"+id, `{"expectedRevision":1,"instructions":"Look twice.","scope":"all_channels"}`), "skill")
	if at(now, "revision") != 2.0 || at(now, "slug") != "triage" || at(now, "instructions") != "Look twice." || at(now, "scope") != "all_channels" {
		t.Errorf("after a change: %v", now)
	}
	if all := c.must("GET", api+"/skills", "")["skills"].([]any); len(all) != 3 || at(all[2], "revision") != 2.0 {
		t.Errorf("the skills are %v", all)
	}
	before := s.latest().ID
	for i, bad := range []struct {
		method, path, body string
		status             int
		says               string
	}{
		{"PATCH", "/skills/" + id, `{"expectedRevision":1,"slug":"other"}`, 409, "changed in the meantime"},
		{"PATCH", "/skills/" + id, `{"slug":"other"}`, 400, "Set expectedRevision"},
		{"PATCH", "/skills/" + id, `{"expectedRevision":2,"channelId":"C0E2EC0001"}`, 400, "unknown field"},
		{"PATCH", "/skills/" + id, `{"expectedRevision":2,"scope":"some"}`, 400, "scope must be"},
		{"POST", "/skills", `{"slug":"x","description":"x"}`, 400, "The instructions are missing."},
		{"POST", "/skills", `{"slug":"own","description":"x","instructions":"x"}`, 409, "already has a skill"},
		{"POST", "/skills", `{"channelId":"C0E2E09999","slug":"x","description":"x","instructions":"x"}`, 404, "does not exist"},
		{"POST", "/skills", `{"channelId":"C0E2EC0001","slug":"x","description":"x","instructions":"x","scope":"all_channels"}`, 400, "only in this channel"},
		{"GET", "/skills/sk-0000000000000000", "", 404, "does not exist"},
		{"GET", "/channels/C0E2E09999/skills", "", 404, "does not exist"},
		{"DELETE", "/skills/" + id, `{}`, 400, "Set expectedRevision"},
		{"DELETE", "/skills/" + id, `{"expectedRevision":1}`, 409, "changed in the meantime"},
		{"PUT", "/channels/" + rig.Channel + "/skills", `{"fingerprint":"x"}`, 400, "Set skillIds"},
		{"PUT", "/channels/" + rig.Channel + "/skills", `{"skillIds":[],"fingerprint":"x"}`, 409, "changed in the meantime"},
		{"PUT", "/channels/" + rig.Channel + "/skills", `{"skillIds":["sk-0"],"fingerprint":"` + fingerprint + `"}`, 400, "This workspace has no skill"},
	} {
		if status, out := c.call(bad.method, api+bad.path, bad.body); status != bad.status || !strings.Contains(at(out, "error").(string), bad.says) {
			t.Errorf("%s: %s %s answers %d %v", strconv.Itoa(i), bad.method, bad.path, status, out)
		}
	}
	if s.latest().ID != before {
		t.Errorf("a refused request changed something: %+v", s.latest())
	}
	c.must("DELETE", api+"/skills/"+id, `{"expectedRevision":2}`)
	if _, there := s.library()["triage"]; there {
		t.Error("the skill is still there")
	}
}

func TestOnlyAnAdministratorChoosesSkillsWhereOthersRead(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SKL-11")
	s := open(t)
	one := s.skill("", "one")
	s.Slack.SetShared(rig.Channel, true)
	b, chief := s.signedIn(worker), s.signedIn(boss)
	chief.send(http.MethodPost, alerts, url.Values{"enabled": {"false"}})
	chief.send(http.MethodPost, alerts, url.Values{"enabled": {"true"}})
	page := b.open(alerts + "/tools")
	has(t, "the page of a member", page.text(), "From the workspace one How to one.", "only an administrator chooses its skills")
	lacks(t, "the page of a member", page.Body, "<button>Save skills")
	p := b.send(http.MethodPost, alerts+"/tools/skills", url.Values{"was_" + one.ID: {""}, one.ID: {"true"}})
	if got := s.chosen(); p.Status != http.StatusForbidden || len(got) != 0 {
		t.Errorf("a member lets people outside read %q: %d", got, p.Status)
	}
	chief.submit(chief.open(alerts+"/tools"), "Save skills", one.ID, "true")
	if got := s.chosen(); !slices.Equal(got, []string{"one"}) {
		t.Errorf("an administrator chose %q", got)
	}
}
