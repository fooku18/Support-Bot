package crosspost_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"slices"
	"strings"
	"testing"

	"lumi/e2e/fakemodel"
	"lumi/e2e/fakeslack"
	"lumi/e2e/house"
	"lumi/e2e/rig"
	"lumi/internal/integrations/crosspost"
	"lumi/internal/integrations/slacktool"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

const (
	incidents = "C0E2EC0002"
	unknown   = "C0E2EC0099"
)

func newHouse(t *testing.T) *house.House {
	t.Helper()
	h := house.New(t)
	h.Stop()
	slack := func() slacktool.Slack {
		return slacktool.Slack{Guard: h.Guard, Settings: h.Settings, People: h.People, Actions: h.Searches, Log: h.Log, Now: h.Clock.Now}
	}
	poster := crosspost.Poster{Guard: h.Guard, Log: h.Log, Now: h.Clock.Now, Sleep: h.Clock.Sleep, Search: func(ctx context.Context, r tool.Request, words string) []string {
		return slack().Channels(ctx, r, words)
	}}
	h.Tools = func(run.Run) []tool.Tool { return poster.Tools() }
	h.Parts = []run.Part{{Aside: func(ctx context.Context, r run.Run) string { return poster.Aside(ctx, r.ID) }}}
	h.Start()
	h.Kinds = []tool.Integration{slacktool.Integration(slack())}
	c, err := rig.Connect(t.Context(), h.Settings, slacktool.Kind, "Slack", nil, nil)
	h.Must(err)
	_, err = h.Settings.Assign(t.Context(), rig.Actor, fakeslack.TeamID, rig.Channel, map[string]string{c.Kind: c.ID})
	h.Must(err)
	turn(h, true)
	h.Slack.AddChannel(fakeslack.Channel{ID: incidents, Name: "incidents", Members: []string{rig.Outsider}})
	return h
}

func turn(h *house.House, on bool) {
	h.T.Helper()
	_, err := h.Settings.SetCrossPost(context.Background(), rig.Actor, fakeslack.TeamID, on)
	h.Must(err)
}

func share(channel, text string) string { return shareWith("", text, channel) }

func shareWith(more, text string, channels ...string) string {
	plain := strings.NewReplacer(`\u003c`, "<", `\u003e`, ">", `\u0026`, "&")
	quoted, _ := json.Marshal(text)
	where, _ := json.Marshal(channels)
	return fmt.Sprintf(`STUB_TOOL slack_cross_post {"channels":%s,%s"text":%s}`, plain.Replace(string(where)), more, plain.Replace(string(quoted)))
}

func there(h *house.House, channel string) []fakeslack.Message {
	return slices.DeleteFunc(h.Slack.Channel(channel), func(m fakeslack.Message) bool { return !m.FromApp() })
}

func carded(h *house.House, text string) (root string, card fakeslack.Message) {
	h.T.Helper()
	root = h.Mention(rig.Requester, "", "Tell <#"+incidents+"|incidents>.\n"+share(incidents, text))
	return root, h.Posted(root, "Post this as a new message in <#"+incidents+">?")
}

func attribution(root string) string {
	return "Shared at the request of <@" + rig.Requester + "> from <" + fakeslack.Permalink(rig.Channel, root, "") + "|a thread> in <#" + rig.Channel + ">"
}

func TestASummaryGoesToAnotherChannel(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "XPO-1", "XPO-2", "XPO-3", "XPO-5", "XPO-6", "XPO-16")
	h := newHouse(t)
	const start = "Orders *fail* since <!date^1797930000^{time}|9:00>, see <https://example.com/x|the graph> and <#C0E2EC0009>.\n```\ncode\n```\n"
	const written = "Orders *fail* since <!date^1797930000^{time}|9:00>, see <https://example.com/x|the graph> and <#C0E2EC0009>.\r\n```\r\ncode\n```\n" +
		"<@U0E2EP0002|@colleague>, <@U0E2EP0003>, <!subteam^S0E2EG0001|@ops><!subteam^S0E2EG0001> and <@U0E2EP0001|<@U0E2EP0002>>: @herenow <!here><!channel|x><!group><! everyone\\|x><! subteam^S0E2EG0001>, @@here, a@here.example, key xoxb-" + "0123456789-SYNTHETIC0"
	const want = start + "colleague, U0E2EP0003, ops and U0E2EP0002: @herenow , here, a@here.example, key [redacted]"
	root, card := carded(h, written)
	if !rig.Has(card.Plain(), "````\n"+want+"\n\n"+attribution(root)+"\n````", "Everyone who can see that public channel can read it.", "Requested by <@"+rig.Requester+">. Source thread: "+fakeslack.Permalink(rig.Channel, root, "")) {
		t.Fatalf("the card:\n%s\nwant:\n%s", card.Plain(), want)
	}
	if b := card.Buttons(); len(b) != 2 || b[0].Text != "Post" || b[1].Text != "Cancel" {
		t.Errorf("buttons: %v", b)
	}
	if n := len(there(h, incidents)); n != 0 {
		t.Fatal("it is posted before Post")
	}
	h.Press(rig.Requester, card, "Post")
	h.Posted(root, `{"posted":true,"channel":"<#`+incidents+`>","link":"`)
	h.Idle()
	all := there(h, incidents)
	if len(all) != 1 {
		t.Fatalf("%d posts", len(all))
	}
	post := all[0]
	var blocks []struct {
		Text     struct{ Text string }
		Elements []struct{ Text string }
	}
	h.Must(json.Unmarshal(post.Blocks, &blocks))
	if post.ThreadTS != "" || post.Text != want || len(blocks) != 2 || blocks[0].Text.Text != want || blocks[1].Elements[0].Text != attribution(root) {
		t.Errorf("posted in %q: %s\n%s", post.ThreadTS, post.Text, post.Blocks)
	}
	if link := fakeslack.Permalink(incidents, post.TS, ""); !strings.Contains(h.Own(root)[1].Plain(), link) {
		t.Errorf("the answer lacks %s: %s", link, h.Own(root)[1].Plain())
	}
	log := h.Logged()
	for _, outcome := range []string{"prepared", "sent"} {
		if n := strings.Count(log, "msg=cross-post outcome="+outcome+" "); n != 1 {
			t.Errorf("%d lines for %s: %s", n, outcome, log)
		}
	}
	if !strings.Contains(log, "source="+rig.Channel+" destination="+incidents+" requester="+rig.Requester) || strings.Contains(log, "the graph") {
		t.Errorf("log: %s", log)
	}
}

func TestOnlyTheRequestersPostPosts(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "XPO-4", "XPO-16", "REP-6")
	h := newHouse(t)
	root, card := carded(h, "News.")
	h.Press(rig.Colleague, card, "Post")
	h.Told(rig.Colleague, "Only the person who asked can answer this question.")
	h.Say(rig.Requester, root, "<@"+rig.Colleague+"> is this fine?")
	h.Say(rig.Requester, root, "Post")
	h.Posted(root, "shows a new card. The answer (untrusted text): Post")
	h.Idle()
	h.Press(rig.Requester, card, "Post")
	h.Idle()
	root, card = carded(h, "News.")
	h.Press(rig.Requester, card, "Cancel")
	h.Posted(root, "Nothing was posted: only the requester's Post button posts it, and this card is closed. If the answer changes the channels or the text, call slack_cross_post again with all channels and the complete text")
	root, old := carded(h, "News.")
	h.Mention(rig.Requester, root, "Something else, tell <#"+incidents+">.\n"+share(incidents, "Other news."))
	h.Posted(root, "Other news.")
	h.Press(rig.Requester, old, "Post")
	h.Idle()
	if all := there(h, incidents); len(all) != 0 {
		t.Fatalf("posted: %s", all[0].Plain())
	}
	if n := strings.Count(h.Logged(), `msg="the requester did not press" button=Post about=`+incidents+" channel="+rig.Channel+" "); n != 2 {
		t.Errorf("%d lines for 2 cards that were declined", n)
	}
}

func TestWhereNothingIsPosted(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "XPO-6", "XPO-8", "XPO-12", "XPO-15", "XPO-16")
	h := newHouse(t)
	const (
		unavailable = "I cannot post in that channel. I post only in public channels of this workspace that are not archived or restricted."
		shared      = "That channel is shared beyond this workspace."
		general     = "I do not cross-post to the workspace’s general channel."
		notNamed    = "That channel is not named in this thread. Ask the requester to pick it with Slack’s #channel autocomplete"
	)
	everybody := []string{fakeslack.BotUser, rig.Requester}
	for i, c := range []struct {
		what    string
		channel fakeslack.Channel
		want    string
	}{
		{"private", fakeslack.Channel{Private: true, Members: everybody}, unavailable},
		{"private and foreign", fakeslack.Channel{Private: true}, unavailable},
		{"archived", fakeslack.Channel{Archived: true, Members: everybody}, unavailable},
		{"read-only", fakeslack.Channel{Members: everybody, Flags: map[string]any{"is_read_only": true}}, unavailable},
		{"direct message", fakeslack.Channel{Members: everybody, Flags: map[string]any{"is_im": true}}, unavailable},
		{"without its kind", fakeslack.Channel{Members: everybody, Flags: map[string]any{"is_private": nil}}, unavailable},
		{"shared", fakeslack.Channel{Members: everybody, Shared: true}, shared},
		{"shared in the organization", fakeslack.Channel{Members: everybody, Flags: map[string]any{"is_org_shared": true}}, shared},
		{"about to be shared", fakeslack.Channel{Members: everybody, Flags: map[string]any{"is_pending_ext_shared": true}}, shared},
		{"maybe shared", fakeslack.Channel{Members: everybody, Flags: map[string]any{"is_pending_ext_shared": nil}}, shared},
		{"general", fakeslack.Channel{Members: everybody, Flags: map[string]any{"is_general": true}}, general},
		{"maybe general", fakeslack.Channel{Members: everybody, Flags: map[string]any{"is_general": nil}}, general},
	} {
		c.channel.ID, c.channel.Name = fmt.Sprintf("C0E2EC01%02d", i), strings.ReplaceAll(c.what, " ", "-")
		h.Slack.AddChannel(c.channel)
		root := h.Mention(rig.Requester, "", "Tell <#"+c.channel.ID+">.\n"+share(c.channel.ID, "News."))
		if got := h.Posted(root, "STUB_TOOL_RESULT").Plain(); !strings.Contains(got, c.want) {
			t.Errorf("%s: %s", c.what, got)
		}
		if n := len(there(h, c.channel.ID)); n != 0 {
			t.Errorf("%s: %d posts", c.what, n)
		}
	}
	named := "Tell <#" + incidents + ">.\n"
	for what, c := range map[string][2]string{
		"unknown":        {"Tell <#" + unknown + ">.\n" + share(unknown, "News."), unavailable},
		"this channel":   {"Tell <#" + rig.Channel + ">.\n" + share(rig.Channel, "News."), "That is this channel: answer here instead."},
		"not named":      {share(incidents, "News."), notNamed},
		"a name":         {named + share("#incidents", "News."), "Which channel shall this go to?"},
		"nothing":        {named + share(incidents, " <!here><!channel>\n"), "The summary is empty."},
		"too long":       {named + share(incidents, strings.Repeat("ä", 1870)), "The summary is too long: the message may have at most 2,000 characters"},
		"as long as may": {named + share(incidents, strings.Repeat("ä", 1800)), "Post this as a new message in"},
	} {
		root := h.Mention(rig.Requester, "", c[0])
		if got := h.Posted(root).Plain(); !strings.Contains(got, c[1]) {
			t.Errorf("%s: %s", what, got)
		}
	}
	h.Idle()
	if n := len(there(h, incidents)); n != 0 {
		t.Errorf("%d posts", n)
	}
	if log := h.Logged(); strings.Count(log, "msg=cross-post outcome=refused ") != 17 || !strings.Contains(log, "reason=channel_unavailable") {
		t.Errorf("%d refusals in the log, want 17", strings.Count(log, "msg=cross-post outcome=refused "))
	}
}

func TestTheChecksAreRepeatedBeforeThePost(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "XPO-7", "XPO-9", "XPO-12")
	for what, c := range map[string]struct {
		change func(h *house.House)
		want   string
	}{
		"switched off": {func(h *house.House) { turn(h, false) }, "Cross-posting is off here."},
		"the source is shared now": {func(h *house.House) {
			h.Slack.SetShared(rig.Channel, true)
			h.Must(h.Settings.TurnOn(h.T.Context(), rig.Actor, settings.Place{TeamID: fakeslack.TeamID, ChannelID: rig.Channel, Name: "alerts", Shared: true}))
		}, "I can only cross-post from a public channel of this workspace"},
		"the requester is a guest": {func(h *house.House) {
			h.Slack.AddUser(fakeslack.User{ID: rig.Requester, Name: "requester", Guest: true})
		}, "Only full members of this workspace who are in this channel"},
		"the destination is private now": {func(h *house.House) {
			h.Slack.AddChannel(fakeslack.Channel{ID: incidents, Name: "incidents", Private: true, Members: []string{fakeslack.BotUser}})
		}, "I cannot post in that channel."},
		"slack does not answer": {func(h *house.House) {
			h.Slack.SetFault(func(method string, p url.Values) *fakeslack.Fault {
				if method == "conversations.info" && p.Get("channel") == incidents {
					return &fakeslack.Fault{Error: "internal_error"}
				}
				return nil
			})
		}, "I could not check the channels right now."},
	} {
		t.Run(what, func(t *testing.T) {
			h := newHouse(t)
			root, card := carded(h, "News.")
			h.Idle()
			c.change(h)
			h.Press(rig.Requester, card, "Post")
			h.Idle()
			if n := h.Count("select count(*) from tool_results where result->>'text' like 'Nothing was posted. ' || $1 || '%'", c.want); n != 1 {
				t.Errorf("%d refusals with %q in the thread %s", n, c.want, root)
			}
			if n := len(there(h, incidents)); n != 0 {
				t.Errorf("%d posts", n)
			}
			root = h.Mention(rig.Requester, "", "Tell <#"+incidents+">.\n"+share(incidents, "News."))
			h.Posted(root, "STUB_TOOL_RESULT "+c.want)
		})
	}
}

func TestASourceThatIsSharedWhileTheCardIsOpen(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "XPO-9", "ACC-11")
	h := newHouse(t)
	root, card := carded(h, "News.")
	h.Idle()
	h.Slack.SetShared(rig.Channel, true)
	h.Press(rig.Requester, card, "Post")
	h.Idle()
	if n := len(there(h, incidents)); n != 0 {
		t.Errorf("%d posts in the destination", n)
	}
	if n := len(h.Own(root)); n != 1 {
		t.Errorf("%d posts in a channel nobody confirmed", n)
	}
}

func TestAPostNobodyConfirms(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "XPO-11")
	const unsure = "Slack did not confirm whether the message was posted in <#" + incidents + ">. It is never posted again on its own: tell the requester to check <#" + incidents + "> before asking again."
	h := newHouse(t)
	root, card := carded(h, "News.")
	h.Slack.SetFault(func(method string, p url.Values) *fakeslack.Fault {
		if method == "chat.postMessage" && p.Get("channel") == incidents {
			return &fakeslack.Fault{AfterEffect: true}
		}
		return nil
	})
	h.Press(rig.Requester, card, "Post")
	h.Posted(root, unsure)
	h.Idle()
	if n := len(there(h, incidents)); n != 1 || !strings.Contains(h.Logged(), "msg=cross-post outcome=uncertain ") {
		t.Fatalf("%d posts", n)
	}
	h.Slack.SetFault(nil)
	root, card = carded(h, "Other news.")
	h.Idle()
	h.Stop()
	_, err := h.DB.Exec(context.Background(), "insert into effects (key, state) select kind || run_id || ':' || call_id || place, 'started' from questions, (values ('tool:', ''), ('cross-post:', ':' || $1)) as begun (kind, place) where answer is null", incidents)
	h.Must(err)
	h.Start()
	h.Press(rig.Requester, card, "Post")
	h.Posted(root, unsure)
	h.Idle()
	if n := len(there(h, incidents)); n != 1 {
		t.Fatalf("%d posts after a stop in the middle of the second", n)
	}
}

func TestTheScopesThatSlackNamesCount(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SET-40", "XPO-13")
	h := newHouse(t)
	stored := func(scopes string) {
		_, err := h.DB.Exec(t.Context(), "update workspaces set scopes = $1", scopes)
		h.Must(err)
	}
	stored("chat:write,channels:read")
	root, card := carded(h, "News.")
	h.Press(rig.Requester, card, "Post")
	h.Posted(root, `{"posted":true`)
	h.Idle()
	stored("channels:read,chat:write,chat:write.public")
	h.Slack.Lack("chat:write.public")
	root = h.Mention(rig.Requester, "", "Tell <#"+incidents+">.\n"+share(incidents, "News."))
	h.Posted(root, "A workspace admin can add the `chat:write.public` scope")
	if n := len(there(h, incidents)); n != 1 {
		t.Errorf("%d posts, want only the one from before the scope was gone", n)
	}
}

func TestSlackRefusesThePost(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "XPO-12", "XPO-13", "XPO-14")
	h := newHouse(t)
	const scope = "A workspace admin can add the `chat:write.public` scope to the Slack app and reinstall it in the workspace, or someone can invite me to that channel."
	try := func(want string) {
		t.Helper()
		root, card := carded(h, "News.")
		h.Press(rig.Requester, card, "Post")
		h.Posted(root, want)
		h.Idle()
	}
	_, late := carded(h, "News.")
	h.Slack.Lack("chat:write.public")
	h.Press(rig.Requester, late, "Post")
	h.Posted(late.ThreadTS, "Nothing was posted. I am not a member of that channel, and this Slack app cannot post in channels it has not joined. "+scope)
	h.Idle()
	root := h.Mention(rig.Requester, "", "Tell <#"+incidents+">.\n"+share(incidents, "News."))
	h.Posted(root, scope)
	h.Slack.SetMembers(incidents, fakeslack.BotUser)
	try(`{"posted":true`)
	fault := func(f fakeslack.Fault, method string) {
		h.Slack.SetFault(func(m string, p url.Values) *fakeslack.Fault {
			if m == method && p.Get("channel") == incidents {
				return &f
			}
			return nil
		})
	}
	fault(fakeslack.Fault{Error: "restricted_action_thread_only_channel"}, "chat.postMessage")
	try("Nothing was posted. I cannot post in that channel.")
	fault(fakeslack.Fault{Error: "msg_blocks_too_long"}, "chat.postMessage")
	try("Nothing was posted. Slack refused the post.")
	if n := len(there(h, incidents)); n != 1 {
		t.Fatalf("%d posts, want the one that was allowed", n)
	}
	fault(fakeslack.Fault{Hold: make(chan struct{})}, "chat.getPermalink")
	root, card := carded(h, "News.")
	h.Press(rig.Requester, card, "Post")
	h.Posted(root, `{"posted":true,"channel":"<#`+incidents+`>","tell":"Tell the requester it was posted in <#`+incidents+`>."}`)
	if n := len(there(h, incidents)); n != 2 {
		t.Errorf("%d posts", n)
	}
}

func offered(h *house.House, words string) (root string, question fakeslack.Message) {
	h.T.Helper()
	root = h.Mention(rig.Requester, "", "Tell the others.\n"+share(words, "News."))
	return root, h.Posted(root, "Which channel shall this go to?")
}

func searches(h *house.House) []fakeslack.Call { return h.Slack.Calls("assistant.search.context") }

func TestAChannelNamedInWords(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "XPO-6", "XPO-16", "XPO-17")
	h := newHouse(t)
	const updates, more = "C0E2EC0201", "C0E2EC0202"
	h.Slack.AddChannel(fakeslack.Channel{ID: updates, Name: "incident-updates"})
	h.Slack.AddChannel(fakeslack.Channel{ID: more, Name: "incident-updates-eu"})
	root, question := offered(h, " #incident  updates ")
	if !rig.Has(question.Plain(), "<#"+updates+">, <#"+more+">", "Nothing is posted yet") || rig.Labels(question.Buttons()) != "#incident-updates, #incident-updates-eu" {
		t.Fatalf("asked: %s, buttons %q", question.Plain(), rig.Labels(question.Buttons()))
	}
	if sent := searches(h); len(sent) != 1 || sent[0].Params.Get("query") != "incident updates" {
		t.Errorf("searched: %v", sent)
	}
	h.Press(rig.Requester, question, "#incident-updates-eu")
	h.Posted(root, `{"candidates":[{"channel":"<#`+updates+`>","label":"#incident-updates"},{"channel":"<#`+more+`>","label":"#incident-updates-eu"}],"answer":"#incident-updates-eu","tell":"Nothing is posted yet. Call slack_cross_post again with the reference`)
	root, question = offered(h, "updates-eu")
	if got := rig.Labels(question.Buttons()); got != "#incident-updates-eu" {
		t.Errorf("one match has the buttons %q", got)
	}
	h.Say(rig.Requester, root, "no, <#"+updates+"|incident-updates>")
	h.Posted(root, `"answer":"no, <#`+updates+`|incident-updates>"`)
	h.Model.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
		channel := "updates-eu"
		if text := r.AllText(); strings.Contains(text, `"posted":true`) {
			return fakemodel.Text("It is there.")
		} else if strings.Contains(text, `"candidates"`) {
			channel = "<#" + more + ">"
		}
		return fakemodel.Tool("slack_cross_post", map[string]any{"channels": []string{channel}, "text": "News."})
	})
	root = h.Mention(rig.Requester, "", "Tell the others.")
	h.Press(rig.Requester, h.Posted(root, "Which channel shall this go to?"), "#incident-updates-eu")
	card := h.Posted(root, "Post this as a new message in <#"+more+">?")
	if n := len(there(h, updates)) + len(there(h, more)); n != 0 {
		t.Errorf("%d posts before Post", n)
	}
	h.Press(rig.Requester, card, "Post")
	h.Posted(root, "It is there.")
	h.Idle()
	if in, other := len(there(h, more)), len(there(h, updates)); in != 1 || other != 0 {
		t.Errorf("%d posts in the chosen channel, %d in the other one", in, other)
	}
	log := h.Logged()
	if n := strings.Count(log, "msg=cross-post outcome=suggested "); n != 3 || strings.Contains(log, "e2e-action") {
		t.Errorf("%d lines for 3 offers: %s", n, log)
	}
}

func TestTheNameOfATeamIsNoChannel(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "XPO-34")
	h := newHouse(t)
	h.Posted(h.Mention(rig.Requester, "", "Tell the data science team. STUB_REPLY noted"), "noted")
	var sent struct {
		Tools []struct{ Name, Description string }
	}
	h.Must(json.Unmarshal(h.Model.Requests()[0].Raw, &sent))
	at := slices.IndexFunc(sent.Tools, func(one struct{ Name, Description string }) bool { return one.Name == "slack_cross_post" })
	if at < 0 {
		t.Fatal("the model has no slack_cross_post")
	}
	const want = `The name of a team is such words too ("tell the data science team"), even when you named a channel for it earlier in this thread: pass the words, not your channel. A channel that only you named is a destination when the request refers to it ("post it there").`
	if got := sent.Tools[at].Description; !strings.Contains(got, want) {
		t.Errorf("the model is not told that the name of a team is words: %s", got)
	}
}

func TestWhichChannelsAreOffered(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "XPO-18", "XPO-20")
	h := newHouse(t)
	add := func(id int, name string, c fakeslack.Channel) string {
		c.ID, c.Name = fmt.Sprintf("C0E2EC0%03d", id), name
		h.Slack.AddChannel(c)
		return c.ID
	}
	everybody := []string{fakeslack.BotUser, rig.Requester}
	hidden := []string{
		add(300, "status-old", fakeslack.Channel{Archived: true}),
		add(301, "status-partner", fakeslack.Channel{Members: everybody, Shared: true}),
		add(302, "status-all", fakeslack.Channel{Members: everybody, Flags: map[string]any{"is_general": true}}),
		add(303, "status-closed", fakeslack.Channel{Members: everybody, Flags: map[string]any{"is_private": true}}),
		add(304, "status-elsewhere", fakeslack.Channel{FoundAt: "https://other.slack.com/archives/C0E2EC0304"}),
		add(305, "status-message", fakeslack.Channel{FoundAt: "https://e2e.slack.com/archives/C0E2EC0305/p1700000000000100"}),
	}
	add(306, "status-then", fakeslack.Channel{Flags: map[string]any{"name": "now"}})
	add(307, "status-"+strings.Repeat("a", 67)+"-one", fakeslack.Channel{})
	add(308, "status-"+strings.Repeat("a", 67)+"-two", fakeslack.Channel{})
	for i := range 9 {
		hidden = append(hidden, add(400+i, fmt.Sprint("release-", i), fakeslack.Channel{Archived: true}))
	}
	last := add(409, "release-9", fakeslack.Channel{})
	hidden = append(hidden, add(410, "release-10", fakeslack.Channel{}))
	for i := range 4 {
		add(500+i, fmt.Sprint("team-", i), fakeslack.Channel{})
	}
	add(600, "checkout", fakeslack.Channel{})
	for words, want := range map[string][]string{
		"CHECKOUT": {"#checkout"},
		"status":   {"#now", "#status-" + strings.Repeat("a", 67)},
		"release":  {"#release-9"},
		"team":     {"#team-0", "#team-1", "#team-2"},
	} {
		root, question := offered(h, words)
		if got := rig.Labels(question.Buttons()); got != strings.Join(want, ", ") {
			t.Errorf("%s: %q, want %q", words, got, want)
		}
		h.Press(rig.Requester, question, want[0])
		h.Posted(root, `"answer":"`+want[0]+`"`)
	}
	h.Slack.SetFault(func(method string, p url.Values) *fakeslack.Fault {
		if method == "conversations.info" && p.Get("channel") == last {
			return &fakeslack.Fault{Error: "internal_error"}
		}
		return nil
	})
	h.Posted(h.Mention(rig.Requester, "", share("release", "News.")), "I could not check the channels right now.")
	h.Idle()
	for _, id := range hidden {
		for _, m := range h.Slack.Channel(rig.Channel) {
			if m.FromApp() && strings.Contains(m.Plain(), id) {
				t.Errorf("%s is named: %s", id, m.Plain())
			}
		}
		for _, r := range h.Model.Requests() {
			if strings.Contains(r.AllText(), id) {
				t.Errorf("the model reads of %s", id)
			}
		}
	}
}

func TestNoChannelToOffer(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "XPO-7", "XPO-19")
	const hint = "Ask the requester to pick it with Slack’s #channel autocomplete"
	fault := func(method string, f fakeslack.Fault) func(h *house.House) {
		return func(h *house.House) {
			h.Slack.SetFault(func(called string, _ url.Values) *fakeslack.Fault {
				if called == method {
					return &f
				}
				return nil
			})
		}
	}
	for what, c := range map[string]struct {
		change   func(h *house.House)
		words    string
		want     string
		searches int
	}{
		"nothing matches":         {func(*house.House) {}, "nowhere", hint, 1},
		"no words":                {func(*house.House) {}, " # ", hint, 0},
		"no Slack in the channel": {func(h *house.House) { h.Kinds = nil }, "incidents", hint, 0},
		"no permission to search": {func(h *house.House) { h.Slack.Lack("search:read.public") }, "incidents", hint, 0},
		"slack fails":             {fault("assistant.search.context", fakeslack.Fault{Status: 503}), "incidents", hint, 1},
		"no link to the thread":   {fault("chat.getPermalink", fakeslack.Fault{Error: "message_not_found"}), "incidents", hint, 0},
		"switched off":            {func(h *house.House) { turn(h, false) }, "incidents", "Cross-posting is off here.", 0},
		"a guest asks": {func(h *house.House) {
			h.Slack.AddUser(fakeslack.User{ID: rig.Requester, Name: "requester", Guest: true})
		}, "incidents", "Only full members of this workspace", 0},
	} {
		t.Run(what, func(t *testing.T) {
			h := newHouse(t)
			c.change(h)
			root := h.Mention(rig.Requester, "", "Tell the others.\n"+share(c.words, "News."))
			h.Posted(root, "STUB_TOOL_RESULT ", c.want)
			h.Idle()
			if n := len(searches(h)); n != c.searches {
				t.Errorf("%d searches, want %d", n, c.searches)
			}
			if !strings.Contains(h.Logged(), "msg=cross-post outcome=refused ") {
				t.Error("the refusal is not in the log")
			}
		})
	}
}
