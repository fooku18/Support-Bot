package bot_test

import (
	"encoding/json"
	"fmt"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"
	"unicode/utf16"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

const (
	offHere  = "*In this workspace, off here*"
	byAnyone = "\nChannel members can add (not guests): "
	byAdmins = "\nAn admin can add: "
	addThere = "\nAdd a server on the Tools tab in the <https://lumi.example.com/workspaces/" + fakeslack.TeamID + "/channels/" + rig.Channel + "/tools|channel settings>."
)

func (b *bench) server(label string, forMembers bool) settings.Connection {
	b.T.Helper()
	slug := fmt.Sprintf("other%d", b.Count("select count(*) from connections"))
	c, err := rig.Connect(b.T.Context(), b.Settings, b.kind(settings.Remote), label, map[string]any{"slug": slug}, nil)
	b.Must(err)
	if forMembers {
		b.Must(b.Settings.OpenToMembers(b.T.Context(), rig.Actor, fakeslack.TeamID, c.ID, true))
	}
	return c
}

func parts(t *testing.T, post fakeslack.Message) []string {
	t.Helper()
	var blocks []struct {
		Text     struct{ Text string }
		Elements []struct{ Text string }
	}
	if err := json.Unmarshal(post.Blocks, &blocks); err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, one := range blocks {
		text := one.Text.Text
		for _, e := range one.Elements {
			text += e.Text
		}
		out = append(out, text)
	}
	return out
}

func (b *bench) helped() []string {
	b.T.Helper()
	post := b.Posted(b.Mention(rig.Requester, "", "!help"), "What I can do")
	if post.Text != "What I can do in this channel" {
		b.T.Errorf("the notification says %q", post.Text)
	}
	return parts(b.T.(*testing.T), post)
}

func TestHelpNamesTheServersThatCanBeAdded(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CMD-45", "CMD-9")
	b := newBench(t)
	b.assign("gitlab", "slack", "datadog")
	b.give("Works here", "Broken here")
	_, err := b.DB.Exec(t.Context(), "update connections set problem = 'refused' where label = 'Broken here'")
	b.Must(err)
	const elsewhere = "T0E2EOTHER"
	b.Must(b.Settings.Pair(t.Context(), rig.Actor, settings.Workspace{TeamID: elsewhere, Name: "Other", BotUserID: "U0E2EOTHER", BotID: "B0E2EOTHER"}, "xoxb-other"))
	label := "Of another workspace"
	_, err = b.Settings.SaveConnection(t.Context(), rig.Actor, elsewhere, "", b.kind(settings.Remote), settings.Edit{Label: &label, Settings: map[string]any{"slug": "other"}})
	b.Must(err)
	before := b.helped()
	if len(before) != 4 || strings.Contains(strings.Join(before, ""), "off here") {
		t.Fatalf("without a server to add, !help says %q", before)
	}

	turned := map[string]bool{}
	for _, one := range []struct {
		label   string
		members bool
	}{{"Release notes", true}, {"Inventory data", true}, {"Audit archive", false}} {
		turned[b.server(one.label, one.members).ID] = true
	}
	check := func(want string) {
		t.Helper()
		if got := b.helped(); !slices.Equal(got, slices.Insert(slices.Clone(before), 2, want)) {
			t.Fatalf("!help says %q, want %q in the middle of %q", got, want, before)
		}
	}
	check(offHere + byAnyone + "Inventory data · Release notes" + byAdmins + "Audit archive" + addThere)

	b.server("Notes <!channel> & <@U0123456789>", false)
	check(offHere + byAnyone + "Inventory data · Release notes" + byAdmins + "Audit archive · Notes &lt;!channel&gt; &amp; &lt;@U0123456789&gt;" + addThere)

	_, err = b.DB.Exec(t.Context(), "update connections set enabled = false where label in ('Inventory data', 'Release notes')")
	b.Must(err)
	check(offHere + byAdmins + "Audit archive · Notes &lt;!channel&gt; &amp; &lt;@U0123456789&gt;" + addThere)

	_, err = b.DB.Exec(t.Context(), "update connections set enabled = label = 'Release notes' where kind = 'mcp' and label not like '% here'")
	b.Must(err)
	check(offHere + byAnyone + "Release notes" + addThere)

	_, err = b.DB.Exec(t.Context(), "update connections set enabled = false where label = 'Release notes'")
	b.Must(err)
	if got := b.helped(); !slices.Equal(got, before) {
		t.Fatalf("with every other server turned off, !help says %q, want %q", got, before)
	}
}

func TestTheServersToAddFollowTheMissingKinds(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CMD-45")
	b := newBench(t)
	b.server("Audit archive", false)
	if got := b.helped(); len(got) != 6 || !strings.HasPrefix(got[2], "*Not available here*") || got[3] != offHere+byAdmins+"Audit archive"+addThere || !strings.HasPrefix(got[4], "*Try asking*") {
		t.Fatalf("!help says %q", got)
	}
}

func TestALateAnswerNamesNoServersInASharedChannel(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CMD-46")
	flags := func(name string, value any) map[string]any {
		all := map[string]any{"is_ext_shared": false, "is_pending_ext_shared": false, "is_org_shared": false}
		all[name] = value
		return all
	}
	for what, c := range map[string]struct {
		flags   map[string]any
		restart bool
		shown   bool
	}{
		"still ours":                       {flags("is_org_shared", false), false, true},
		"still ours after a restart":       {flags("is_org_shared", false), true, true},
		"shared":                           {flags("is_ext_shared", true), false, false},
		"shared after a restart":           {flags("is_ext_shared", true), true, false},
		"about to be shared":               {flags("is_pending_ext_shared", true), false, false},
		"shared within an organization":    {flags("is_org_shared", true), false, false},
		"no word about sharing":            {flags("is_ext_shared", nil), false, false},
		"no word about an invitation":      {flags("is_pending_ext_shared", nil), false, false},
		"no word about the organization":   {flags("is_org_shared", nil), false, false},
		"nothing said after a new restart": {map[string]any{"is_ext_shared": nil, "is_pending_ext_shared": nil, "is_org_shared": nil}, true, false},
	} {
		t.Run(what, func(t *testing.T) {
			t.Parallel()
			b := newBench(t)
			b.server("Audit archive", false)
			b.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
				if method == "chat.postMessage" {
					return &fakeslack.Fault{RetryAfter: 1}
				}
				return nil
			})
			root := b.Mention(rig.Requester, "", "!help")
			rig.Eventually(t, "a post that Slack puts off", func() bool { return len(b.Slack.Calls("chat.postMessage")) > 0 })
			if stored := b.Count("select count(*) from slack_events where id like 'out:%' and payload::text like '%Audit archive%'"); stored != 1 {
				t.Fatalf("%d stored answers name the server", stored)
			}
			if c.restart {
				b.stop()
			}
			b.Slack.AddChannel(fakeslack.Channel{ID: rig.Channel, Name: "alerts", Members: []string{fakeslack.BotUser, rig.Requester}, Flags: c.flags})
			if !c.shown {
				b.Must(b.Settings.TurnOn(t.Context(), rig.Actor, settings.Place{TeamID: fakeslack.TeamID, ChannelID: rig.Channel, Name: "alerts", Shared: true}))
			}
			b.Clock.Advance(time.Minute)
			b.Slack.SetFault(nil)
			if c.restart {
				b.start(run.Standard)
			}
			got := parts(t, b.Posted(root, "What I can do"))
			if shown := slices.Contains(got, offHere+byAdmins+"Audit archive"+addThere); shown != c.shown || !shown && strings.Contains(strings.Join(got, ""), "Audit archive") {
				t.Errorf("the servers are shown: %v, want %v: %q", shown, c.shown, got)
			}
			if want := map[bool]int{true: 6, false: 5}[c.shown]; len(got) != want {
				t.Errorf("%d parts, want %d: %q", len(got), want, got)
			}
			b.own(root, 1)
		})
	}
}

func TestTheListOfServersFitsWithWholeLabels(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CMD-47")
	numbered := func(filler string) func(int) string {
		return func(i int) string { return fmt.Sprintf("%03d", i) + strings.Repeat(filler, 77) }
	}
	size := func(text string) int { return len(utf16.Encode([]rune(text))) }
	for what, c := range map[string]struct {
		label   func(int) string
		members func(int) bool
	}{
		"plain, for members":  {numbered("x"), func(int) bool { return true }},
		"plain, for admins":   {numbered("x"), func(int) bool { return false }},
		"plain, for both":     {numbered("x"), func(i int) bool { return i%2 == 0 }},
		"escaped, for admins": {numbered("&"), func(int) bool { return false }},
		"escaped, for both":   {numbered("&"), func(i int) bool { return i%2 == 0 }},
		"emoji, for both":     {numbered("🦊"), func(i int) bool { return i%2 == 0 }},
		"few for members":     {numbered("&"), func(i int) bool { return i < 2 }},
		"few for admins":      {numbered("&"), func(i int) bool { return i >= 198 }},
	} {
		t.Run(what, func(t *testing.T) {
			t.Parallel()
			b := newBench(t)
			lists := map[bool][]string{}
			for i := range 200 {
				b.server(c.label(i), c.members(i))
				lists[c.members(i)] = append(lists[c.members(i)], strings.ReplaceAll(c.label(i), "&", "&amp;"))
			}
			section := b.helped()[3]
			if n := size(section); n > 3000 || n < 3000-size(strings.ReplaceAll(c.label(0), "&", "&amp;"))-20 {
				t.Errorf("%d characters", n)
			}
			for members, intro := range map[bool]string{true: byAnyone, false: byAdmins} {
				all := lists[members]
				if len(all) == 0 {
					if strings.Contains(section, intro) {
						t.Errorf("an empty list is shown: %s", section)
					}
					continue
				}
				_, line, found := strings.Cut(section, intro)
				line, _, _ = strings.Cut(line, "\n")
				named, more, cut := strings.Cut(line, " and ")
				shown := strings.Split(named, " · ")
				if !found || !slices.Equal(shown, all[:min(len(shown), len(all))]) {
					t.Fatalf("not whole labels: %s", line)
				}
				if left := len(all) - len(shown); cut != (left > 0) || cut && more != fmt.Sprintf("%d more", left) {
					t.Errorf("%d labels are left out and it says %q", left, more)
				}
				if len(all) == 2 && cut {
					t.Errorf("a list that needs little room is cut: %s", line)
				}
			}
			if !strings.HasPrefix(section, offHere+"\n") || !strings.HasSuffix(section, addThere) {
				t.Errorf("the frame is cut: %s", section)
			}
		})
	}
}
