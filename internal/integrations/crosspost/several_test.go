package crosspost_test

import (
	"encoding/json"
	"fmt"
	"net/url"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"lumi/e2e/fakemodel"
	"lumi/e2e/fakeslack"
	"lumi/e2e/house"
	"lumi/e2e/rig"
	"lumi/internal/spec"
)

const unavailable = "I cannot post in that channel. I post only in public channels of this workspace that are not archived or restricted."

var made atomic.Int32

func add(h *house.House, count int, like fakeslack.Channel) (ids []string) {
	for i := range count {
		c := like
		c.ID, c.Name = fmt.Sprintf("C0E2EC%05d", 10_000+made.Add(1)), fmt.Sprint(like.Name, "-", i)
		h.Slack.AddChannel(c)
		ids = append(ids, c.ID)
	}
	return ids
}

func refer(ids ...string) string {
	all := make([]string, len(ids))
	for i, id := range ids {
		all[i] = "<#" + id + ">"
	}
	return strings.Join(all, ", ")
}

func refs(ids []string) []string {
	all := make([]string, len(ids))
	for i, id := range ids {
		all[i] = refer(id)
	}
	return all
}

func several(h *house.House, ids ...string) (root string, card fakeslack.Message) {
	h.T.Helper()
	root = h.Mention(rig.Requester, "", "Tell "+refer(ids...)+".\n"+shareWith("", "News.", refs(ids)...))
	return root, h.Posted(root, "Post this as a new message in ")
}

func current(h *house.House, card fakeslack.Message) fakeslack.Message {
	now, _ := h.Slack.Message(rig.Channel, card.TS)
	return now
}

func result(h *house.House, root string) (text string) {
	h.T.Helper()
	h.Idle()
	h.Must(h.DB.QueryRow(h.T.Context(), "select result->>'text' from tool_results t join runs r on r.id = t.run_id where r.thread_ts = $1 order by r.created_at desc, call_id desc limit 1", root).Scan(&text))
	return text
}

func reported(h *house.House, root string) string {
	h.T.Helper()
	var out struct{ Result, Tell string }
	if text := result(h, root); json.Unmarshal([]byte(text), &out) != nil || !strings.HasPrefix(out.Tell, "Repeat this result to the requester completely") {
		h.T.Fatalf("no report: %s", text)
	}
	return out.Result
}

func posts(h *house.House, ids ...string) string {
	counts := make([]string, len(ids))
	for i, id := range ids {
		counts[i] = fmt.Sprint(len(there(h, id)))
	}
	return strings.Join(counts, " ")
}

func linked(h *house.House, id string) string {
	return "- " + refer(id) + ": " + fakeslack.Permalink(id, there(h, id)[0].TS, "")
}

func onPost(h *house.House, faults map[string]func(times int) *fakeslack.Fault) {
	times := map[string]int{}
	h.Slack.SetFault(func(method string, p url.Values) *fakeslack.Fault {
		at := p.Get("channel")
		if method != "chat.postMessage" || faults[at] == nil {
			return nil
		}
		times[at]++
		return faults[at](times[at])
	})
}

func always(f fakeslack.Fault) func(int) *fakeslack.Fault {
	return func(int) *fakeslack.Fault { return &f }
}

func asked(h *house.House, method, channel string) (times int) {
	for _, call := range h.Slack.Calls(method) {
		if call.Params.Get("channel") == channel {
			times++
		}
	}
	return times
}

func onCheck(h *house.House, channel string, f fakeslack.Fault) {
	h.Slack.SetFault(func(method string, p url.Values) *fakeslack.Fault {
		if method == "conversations.info" && p.Get("channel") == channel {
			return &f
		}
		return nil
	})
}

func TestTheSwitchIsLookedAtLast(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "XPO-7")
	h := newHouse(t)
	ids := add(h, 3, fakeslack.Channel{Name: "team"})
	root, card := several(h, ids...)
	h.Idle()
	checked := make(chan struct{})
	onCheck(h, ids[1], fakeslack.Fault{Hold: checked})
	before := asked(h, "conversations.info", ids[1])
	h.Press(rig.Requester, card, "Post")
	rig.Eventually(t, "the check of the second channel", func() bool { return asked(h, "conversations.info", ids[1]) > before })
	turn(h, false)
	close(checked)
	if got := reported(h, root); posts(h, ids...) != "1 0 0" || !strings.HasPrefix(got, "Posted in:\n"+linked(h, ids[0])+"\nNot posted in:\n- "+refer(ids[1:]...)+": Cross-posting is off here.") {
		t.Errorf("%s posts, reported:\n%s", posts(h, ids...), got)
	}
}

func TestSeveralChannelsGetOneCard(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "XPO-2", "XPO-6", "XPO-16", "XPO-21", "XPO-22", "XPO-25")
	h := newHouse(t)
	open := add(h, 3, fakeslack.Channel{Name: "team"})
	closed := add(h, 2, fakeslack.Channel{Name: "closed", Private: true})
	h.Slack.AddChannel(fakeslack.Channel{ID: "C0E2EC0500", Name: "partners", Shared: true})
	root, card := several(h, open[0], closed[0], open[1], "C0E2EC0500", closed[1], open[2], open[0])
	want := "**Post this as a new message in 3 channels?** " + refer(open...) + ". Everyone who can see these public channels can read it.\n" +
		"**Not possible in**\n- " + refer(closed...) + ": " + unavailable + "\n- <#C0E2EC0500>: That channel is shared beyond this workspace. I cross-post only to channels of this workspace.\n" +
		"```\nNews.\n\n" + attribution(root) + "\n```\nRequested by <@" + rig.Requester + ">. Source thread: " + fakeslack.Permalink(rig.Channel, root, "") +
		"\nTo remove a channel, press **Change channels**. To add one or change the text, reply here."
	if !strings.Contains(card.Plain(), want) || rig.Labels(card.Buttons()) != "Post, Change channels, Cancel" {
		t.Fatalf("the card with %s:\n%s\nwant:\n%s", rig.Labels(card.Buttons()), card.Plain(), want)
	}
	if got := posts(h, open...); got != "0 0 0" {
		t.Fatalf("posts before Post: %s", got)
	}
	h.Press(rig.Requester, card, "Post")
	if got, want := reported(h, root), "Posted in:\n"+linked(h, open[0])+"\n"+linked(h, open[1])+"\n"+linked(h, open[2]); got != want || posts(h, open...) != "1 1 1" {
		t.Errorf("%s posts, reported:\n%s\nwant:\n%s", posts(h, open...), got, want)
	}
	log := h.Logged()
	for outcome, ids := range map[string][]string{"prepared": open, "sent": open, "refused": append(closed, "C0E2EC0500")} {
		for _, id := range ids {
			if n := strings.Count(log, "msg=cross-post outcome="+outcome+" "); n != 3 || !strings.Contains(log, " destination="+id+" ") {
				t.Errorf("%d lines for %s, want one for each of %v", n, outcome, ids)
			}
		}
	}

	root = h.Mention(rig.Requester, "", "Tell "+refer(closed...)+".\n"+shareWith("", "News.", refs(closed)...))
	h.Posted(root, "Nothing is prepared or posted. Tell the requester the reason for every channel:", "- "+refer(closed...)+": "+unavailable)
	root = h.Mention(rig.Requester, "", "Tell "+refer(open[0])+".\n"+shareWith("", "News.", open...))
	h.Posted(root, "Nothing is prepared or posted.", "- "+refer(open[1:]...)+": That channel is not named in this thread.")
	root = h.Mention(rig.Requester, "", "Tell "+refer(open[0], closed[0])+".\n"+shareWith("", "News.", refer(open[0]), refer(closed[0])))
	if card := h.Posted(root, "Post this as a new message in 1 channel?", "Everyone who can see that public channel can read it.", "To add a channel or change the text, reply here."); rig.Labels(card.Buttons()) != "Post, Cancel" {
		t.Errorf("a card with one channel left has %s", rig.Labels(card.Buttons()))
	}
}

func window(h *house.House, card fakeslack.Message) fakeslack.View {
	h.T.Helper()
	before := len(h.Slack.Views())
	h.Press(rig.Requester, card, "Change channels")
	rig.Eventually(h.T, "the window", func() bool { return len(h.Slack.Views()) > before })
	return h.Slack.Views()[before]
}

func ticked(view fakeslack.View) string {
	var shown struct {
		Blocks []struct {
			Element struct {
				Ticked []struct{ Value string } `json:"initial_options"`
			}
		}
	}
	json.Unmarshal(view.View, &shown)
	var ids []string
	for _, b := range shown.Blocks {
		for _, one := range b.Element.Ticked {
			ids = append(ids, one.Value)
		}
	}
	return strings.Join(ids, " ")
}

func TestChannelsAreTakenOffTheCard(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "XPO-16", "XPO-23", "XPO-25")
	h := newHouse(t)
	ids := add(h, 12, fakeslack.Channel{Name: "team"})
	root, card := several(h, ids...)
	h.Press(rig.Colleague, card, "Change channels")
	h.Told(rig.Colleague, "Only the person who asked can answer this question.")
	save := func(view fakeslack.View, first, second []string) string {
		return string(h.Slack.Submit(rig.Requester, view.View, view.State().Check("channels_0", first...).Check("channels_1", second...))(10 * time.Second))
	}
	view := window(h, card)
	if text := string(view.View); !rig.Has(text, "Change channels", `"Channels 1 to 10"`, `"Channels 11 to 12"`, `"mrkdwn"`, ids[0], ids[11]) {
		t.Errorf("the window: %s", text)
	}
	if got := ticked(view); got != strings.Join(ids, " ") {
		t.Errorf("ticked at first: %s", got)
	}
	if got := save(view, nil, nil); !strings.Contains(got, "Select at least one channel.") {
		t.Errorf("without a tick the window says %s", got)
	}
	if got := save(view, ids[1:2], []string{ids[10], "C0E2EC9999"}); got != "null" {
		t.Fatalf("the window says %s", got)
	}
	h.Posted(root, "Post this as a new message in 2 channels?** "+refer(ids[1], ids[10])+".")
	view = window(h, current(h, card))
	if got := ticked(view); got != ids[1]+" "+ids[10] || !strings.Contains(string(view.View), ids[0]) {
		t.Errorf("ticked after a save: %s", got)
	}
	save(view, ids[:2], ids[10:11])
	h.Posted(root, "Post this as a new message in 3 channels?** "+refer(ids[0], ids[1], ids[10])+".", "News.", "To remove a channel, press **Change channels**.")
	h.Idle()
	if got := posts(h, ids...); strings.Contains(got, "1") {
		t.Fatalf("posts before Post: %s", got)
	}
	h.Press(rig.Requester, current(h, card), "Post")
	h.Idle()
	if got := posts(h, ids...); got != "1 1 0 0 0 0 0 0 0 0 1 0" {
		t.Fatalf("posts: %s", got)
	}
	if got := reported(h, root); got != "Posted in:\n"+linked(h, ids[0])+"\n"+linked(h, ids[1])+"\n"+linked(h, ids[10]) {
		t.Errorf("reported:\n%s", got)
	}
	if got := save(view, ids[:1], nil); !strings.Contains(got, "This card is closed, so nothing was saved.") {
		t.Errorf("after the post the window says %s", got)
	}
	h.Press(rig.Requester, card, "Change channels")
	h.Told(rig.Requester, "These buttons no longer work.")
	if n := strings.Count(h.Logged(), "msg=cross-post outcome=channels_saved "); n != 2 {
		t.Errorf("%d lines for two saved choices", n)
	}
}

func TestPostSendsWhatItsCardShowed(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "XPO-24")
	h := newHouse(t)
	ids := add(h, 3, fakeslack.Channel{Name: "team"})
	const outdated = "The card showed other channels than the saved ones, so nothing was posted. Check the channels on the card and press Post again."
	root, card := several(h, ids...)
	h.Idle()
	taken := make(chan struct{})
	h.Slack.SetFault(func(method string, p url.Values) *fakeslack.Fault {
		if method == "chat.update" && p.Get("ts") == card.TS {
			return &fakeslack.Fault{Hold: taken}
		}
		return nil
	})
	view := window(h, card)
	for _, one := range [][]string{ids[:1], ids[:2]} {
		if got := string(h.Slack.Submit(rig.Requester, view.View, view.State().Check("channels_0", one...))(10 * time.Second)); got != "null" {
			t.Fatalf("the window says %s", got)
		}
	}
	h.Press(rig.Requester, card, "Post")
	h.Told(rig.Requester, outdated)
	close(taken)
	h.Posted(root, "Post this as a new message in 2 channels?** "+refer(ids[:2]...)+".")
	h.Idle()
	if got := posts(h, ids...); got != "0 0 0" {
		t.Fatalf("posts of a card that showed other channels: %s", got)
	}
	h.Press(rig.Requester, current(h, card), "Post")
	h.Idle()
	if got := posts(h, ids...); got != "1 1 0" {
		t.Errorf("posts of the card as it was saved: %s", got)
	}

	root, card = several(h, ids...)
	h.Idle()
	h.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method == "chat.update" {
			return &fakeslack.Fault{Error: "edit_window_closed"}
		}
		return nil
	})
	view = window(h, card)
	h.Slack.Submit(rig.Requester, view.View, view.State().Check("channels_0", ids[2]))(10 * time.Second)
	h.Idle()
	before := len(h.Slack.Ephemerals(rig.Requester))
	h.Press(rig.Requester, card, "Post")
	rig.Eventually(t, "the note about the old card", func() bool { return len(h.Slack.Ephemerals(rig.Requester)) > before })
	h.Told(rig.Requester, outdated)
	h.Press(rig.Requester, card, "Cancel")
	h.Posted(root, "Nothing was posted: only the requester's Post button posts it")
	h.Idle()
	if got := posts(h, ids...); got != "1 1 0" {
		t.Errorf("posts of a card that Slack never changed: %s", got)
	}
}

func TestOneChannelThatFailsDoesNotStopTheOthers(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "XPO-11", "XPO-12", "XPO-25", "XPO-28")
	h := newHouse(t)
	ids := add(h, 7, fakeslack.Channel{Name: "team"})
	limited := func(until, seconds int) func(int) *fakeslack.Fault {
		return func(times int) *fakeslack.Fault {
			if times > until {
				return nil
			}
			return &fakeslack.Fault{RetryAfter: seconds}
		}
	}
	onPost(h, map[string]func(int) *fakeslack.Fault{
		ids[0]: always(fakeslack.Fault{Error: "restricted_action"}),
		ids[1]: always(fakeslack.Fault{AfterEffect: true}),
		ids[2]: limited(1, 20),
		ids[3]: limited(9, 5),
		ids[4]: limited(9, 21),
		ids[5]: always(fakeslack.Fault{Error: "is_archived"}),
	})
	root, card := several(h, ids...)
	h.Press(rig.Requester, card, "Post")
	want := "Posted in:\n" + "LINK 2\nLINK 6" + "\nNot posted in:\n- " + refer(ids[0], ids[5]) + ": " + unavailable + "\n- " + refer(ids[3], ids[4]) + ": Slack’s rate limit, try again later.\n" +
		"Not confirmed by Slack, so the message may or may not be there. Check these channels before you ask again:\n- " + refer(ids[1])
	got := reported(h, root)
	if posts(h, ids...) != "0 1 1 0 0 0 1" {
		t.Fatalf("posts: %s", posts(h, ids...))
	}
	if want = strings.NewReplacer("LINK 2", linked(h, ids[2]), "LINK 6", linked(h, ids[6])).Replace(want); got != want {
		t.Errorf("reported:\n%s\nwant:\n%s", got, want)
	}
	tries := ""
	for _, id := range ids {
		n := 0
		for _, call := range h.Slack.Calls("chat.postMessage") {
			if call.Params.Get("channel") == id {
				n++
			}
		}
		tries += fmt.Sprint(n)
	}
	if tries != "1122111" {
		t.Errorf("tries for each channel: %s, want 1122111", tries)
	}
	onPost(h, map[string]func(int) *fakeslack.Fault{ids[0]: func(int) *fakeslack.Fault {
		h.Must(h.DB.QueryRow(t.Context(), "update workspaces set cross_post = false returning 'x'").Scan(new(string)))
		return &fakeslack.Fault{RetryAfter: 1}
	}})
	root, card = several(h, ids[0], ids[6])
	h.Press(rig.Requester, card, "Post")
	if got := reported(h, root); got != "Not posted in:\n- "+refer(ids[0], ids[6])+": Cross-posting is off here. An admin can turn it on for the public channels of this workspace in its defaults." {
		t.Errorf("turned off while the bot waited:\n%s", got)
	}
}

func stopWhileIt(h *house.House, root, method, channel string, times int) {
	h.T.Helper()
	rig.Eventually(h.T, method+" for "+channel, func() bool { return asked(h, method, channel) >= times })
	h.Say(rig.Requester, root, "stop")
	rig.Eventually(h.T, "the stop", func() bool {
		return h.Count("select count(*) from runs where outcome = 'canceled' and thread_ts = $1", root) == 1
	})
	rig.Eventually(h.T, "the end of the stopped event", func() bool { return h.Count("select count(*) from slack_events where handled_at is null") == 0 })
}

func TestAStopEndsThePosts(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "XPO-16", "XPO-29")
	h := newHouse(t)
	ids := add(h, 4, fakeslack.Channel{Name: "team"})
	going := make(chan struct{})
	onPost(h, map[string]func(int) *fakeslack.Fault{ids[1]: always(fakeslack.Fault{Hold: going}), ids[0]: always(fakeslack.Fault{Error: "restricted_action"})})
	root, card := several(h, ids...)
	h.Press(rig.Requester, card, "Post")
	stopWhileIt(h, root, "chat.postMessage", ids[1], 1)
	close(going)
	h.Posted(root, "Stopped by <@"+rig.Requester+">.", "The message may already be in "+refer(ids[1])+".")
	h.Idle()
	if got := posts(h, ids...); got != "0 1 0 0" {
		t.Errorf("posts: %s", got)
	}
	if !strings.Contains(h.Logged(), "msg=cross-post outcome=sent ") {
		t.Error("the log lacks the post that was under way")
	}

	h.Slack.SetFault(nil)
	h.Model.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
		if strings.Contains(r.AllText(), "Posted in:") {
			return &fakemodel.Reply{Status: 400}
		}
		return fakemodel.Tool("slack_cross_post", map[string]any{"channels": refs(ids[2:]), "text": "News."})
	})
	root = h.Mention(rig.Requester, "", "Tell "+refer(ids[2:]...)+".")
	h.Press(rig.Requester, h.Posted(root, "Post this as a new message in 2 channels?"), "Post")
	h.Posted(root, "Something went wrong and I couldn’t finish this.", "The message may already be in "+refer(ids[2:]...)+".")
}

func TestAStopDuringTheChecks(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "XPO-29")
	h := newHouse(t)
	ids := add(h, 2, fakeslack.Channel{Name: "team"})
	root, card := several(h, ids...)
	h.Idle()
	checked, before := make(chan struct{}), asked(h, "conversations.info", ids[1])
	onCheck(h, ids[1], fakeslack.Fault{Hold: checked})
	h.Press(rig.Requester, card, "Post")
	stopWhileIt(h, root, "conversations.info", ids[1], before+1)
	close(checked)
	if text := h.Posted(root, "Stopped by <@"+rig.Requester+">.").Plain(); !strings.Contains(text, "The message may already be in "+refer(ids[0])+".") {
		t.Errorf("the notice: %s", text)
	}
	h.Idle()
	if got := posts(h, ids...); got != "1 0" {
		t.Errorf("posts: %s", got)
	}
}

func TestAStopDuringTheLastPost(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "XPO-29")
	h := newHouse(t)
	going := make(chan struct{})
	onPost(h, map[string]func(int) *fakeslack.Fault{incidents: always(fakeslack.Fault{Hold: going})})
	root, card := carded(h, "News.")
	h.Press(rig.Requester, card, "Post")
	stopWhileIt(h, root, "chat.postMessage", incidents, 1)
	close(going)
	h.Posted(root, "Stopped by <@"+rig.Requester+">.", "The message may already be in "+refer(incidents)+".")
	h.Mention(rig.Requester, root, "Is it there?")
	h.Idle()
	if all := h.Model.Requests(); !strings.Contains(all[len(all)-1].AllText(), `"posted":true,"channel":"`+refer(incidents)+`","link":"`) {
		t.Errorf("the next request does not know that it is there: %s", all[len(all)-1].AllText())
	}
}

func TestARestartFinishesThePosts(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "XPO-11")
	h := newHouse(t)
	ids := add(h, 4, fakeslack.Channel{Name: "team"})
	going := make(chan struct{})
	onPost(h, map[string]func(int) *fakeslack.Fault{ids[1]: always(fakeslack.Fault{Hold: going}), ids[0]: always(fakeslack.Fault{AfterEffect: true})})
	root, card := several(h, ids...)
	h.Press(rig.Requester, card, "Post")
	rig.Eventually(t, "the second post", func() bool {
		return slices.ContainsFunc(h.Slack.Calls("chat.postMessage"), func(c fakeslack.Call) bool { return c.Params.Get("channel") == ids[1] })
	})
	stopping := h.Stopping
	go func() {
		<-stopping
		close(going)
	}()
	h.Stop()
	if got := posts(h, ids...); got != "1 1 0 0" {
		t.Fatalf("posts before the restart: %s", got)
	}
	h.Slack.SetFault(nil)
	h.Start()
	want := "Posted in:\n" + "LINKS" + "\nNot confirmed by Slack, so the message may or may not be there. Check these channels before you ask again:\n- " + refer(ids[0])
	got := reported(h, root)
	if posts(h, ids...) != "1 1 1 1" {
		t.Fatalf("posts after the restart: %s", posts(h, ids...))
	}
	if want = strings.Replace(want, "LINKS", linked(h, ids[1])+"\n"+linked(h, ids[2])+"\n"+linked(h, ids[3]), 1); got != want {
		t.Errorf("reported:\n%s\nwant:\n%s", got, want)
	}
}

func TestWhenTheTimeIsOver(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "XPO-32")
	h := newHouse(t)
	h.Stop()
	h.Limits.Work = 50 * time.Second
	h.Start()
	ids := add(h, 3, fakeslack.Channel{Name: "team"})
	root, card := several(h, ids...)
	h.Press(rig.Requester, card, "Post")
	if got := reported(h, root); posts(h, ids...) != "1 0 0" || got != "Posted in:\n"+linked(h, ids[0])+"\nNot posted in:\n- "+refer(ids[1:]...)+": My time for this request ran out before I reached it." {
		t.Errorf("%s posts, reported:\n%s", posts(h, ids...), got)
	}
}

func TestEightyChannels(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "XPO-7", "XPO-30", "XPO-31")
	h := newHouse(t)
	h.Clock.StopAt(time.Now())
	mine := add(h, 79, fakeslack.Channel{Name: "team", Members: []string{fakeslack.BotUser}})
	ids := append(slices.Clone(mine), incidents)
	asked := func(method string) (n int) { return len(h.Slack.Calls(method)) }
	about := func(id string) (n int) {
		for _, call := range h.Slack.Calls("conversations.info") {
			if call.Params.Get("channel") == id {
				n++
			}
		}
		return n
	}
	h.Posted(h.Mention(rig.Requester, "", shareWith("", "News.", refs(append(ids, "C0E2EC9999"))...)), "This request names 81 channels, and I can post to at most 80 at once. Nothing is prepared or posted. Tell the requester both numbers and ask for fewer channels")
	root, card := several(h, ids...)
	if !strings.Contains(card.Plain(), "in 80 channels?** "+refer(ids...)+".") || about(incidents) != 1 || about(mine[0]) != 0 || asked("users.conversations") != 1 {
		t.Fatalf("%d looks at a channel of the bot, %d at the other, %d lists; the card: %s", about(mine[0]), about(incidents), asked("users.conversations"), card.Plain())
	}
	if n := strings.Count(string(window(h, card).View), `"checkboxes"`); n != 8 {
		t.Errorf("%d groups in the window", n)
	}
	h.Idle()
	members, users, links := asked("conversations.members"), asked("users.info"), asked("chat.getPermalink")
	onPost(h, map[string]func(int) *fakeslack.Fault{
		mine[20]: func(int) *fakeslack.Fault { h.Clock.Advance(11 * time.Second); return nil },
		mine[40]: func(int) *fakeslack.Fault { h.Clock.Advance(9 * time.Second); return nil },
		mine[60]: func(int) *fakeslack.Fault {
			h.Must(h.DB.QueryRow(t.Context(), "update workspaces set cross_post = false returning 'x'").Scan(new(string)))
			return nil
		},
	})
	h.Press(rig.Requester, card, "Post")
	report := reported(h, root)
	for i, id := range ids {
		if n := len(there(h, id)); n != 1 && i <= 60 || n != 0 && i > 60 {
			t.Errorf("%d posts in channel %d; it was turned off after the one with 60", n, i)
		}
	}
	if want := "Posted in:\n- " + strings.Join(refs(ids[:61]), "\n- ") + "\nNot posted in:\n- " + refer(ids[61:]...) + ": Cross-posting is off here."; !strings.HasPrefix(report, want) {
		t.Errorf("reported:\n%s\nwant:\n%s", report, want)
	}
	if n := asked("users.info") - users; n != 2 {
		t.Errorf("the requester was looked up %d times in 20 seconds, want 2", n)
	}
	if n := asked("users.conversations"); n != 3 {
		t.Errorf("%d lists, want one for the card and two for the posts", n)
	}
	if asked("chat.getPermalink") != links {
		t.Error("links were read for more than 20 channels")
	}
	if n := asked("conversations.members") - members; n < 2 {
		t.Errorf("the source was looked at %d times", n)
	}
}
