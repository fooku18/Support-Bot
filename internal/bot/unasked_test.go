package bot_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/e2e/fakemodel"
	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/access"
	"lumi/internal/run"
	"lumi/internal/schema"
	"lumi/internal/settings"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

const alerts = "B0E2EALERT"

func (b *bench) trust(bots ...string) {
	b.T.Helper()
	var list []settings.TrustedBot
	for _, id := range bots {
		list = append(list, settings.TrustedBot{BotID: id, Channels: []string{rig.Channel}})
	}
	_, err := b.Settings.SaveTrustedBots(context.Background(), rig.Actor, fakeslack.TeamID, list)
	b.Must(err)
}

func (b *bench) answersNewMessages(instructions string) {
	b.T.Helper()
	b.Must(rig.Choose(context.Background(), b.Settings, rig.Channel, func(c *settings.Choices) { c.NewThreads, c.Instructions = true, instructions }))
}

func (b *bench) app(id, thread, text string) string {
	return b.Slack.Send(fakeslack.Draft{BotID: id, BotName: "Alerts", Channel: rig.Channel, Thread: thread, Text: text})
}

func newest(r fakemodel.Request) string {
	text := r.AllText()
	for _, start := range []string{"\nNewest message, from Writer:\n", "\n<message>\n"} {
		if _, after, found := strings.Cut(text, start); found {
			return after
		}
	}
	return ""
}

func (b *bench) silentOn(words string, hold time.Duration) {
	b.model.Judge(func(r fakemodel.Request) *fakemodel.Reply {
		reply := fakemodel.Verdict(!strings.Contains(newest(r), words))
		reply.Hold = hold
		return reply
	})
}

func (b *bench) decisions(n int) []fakemodel.Request {
	b.T.Helper()
	rig.Eventually(b.T, "the decision", func() bool { return len(b.model.Decisions()) >= n })
	return b.model.Decisions()
}

type started struct{ User, Kind, State, Outcome string }

func (b *bench) startedBy(source string) (out []started) {
	b.T.Helper()
	rows, err := b.DB.Query(context.Background(), "select user_id, kind, state, outcome from runs where source_ts = $1 order by created_at", source)
	b.Must(err)
	defer rows.Close()
	for rows.Next() {
		var s started
		b.Must(rows.Scan(&s.User, &s.Kind, &s.State, &s.Outcome))
		out = append(out, s)
	}
	return out
}

func (b *bench) startsNothing(source, what string) {
	b.T.Helper()
	b.never(what+" started a run", func() bool { return len(b.startedBy(source)) > 0 })
}

func (b *bench) finished(text string) string {
	b.T.Helper()
	root := b.Mention(rig.Requester, "", "STUB_REPLY "+text)
	b.Posted(root, text)
	b.until(root, "done")
	return root
}

func (b *bench) toldNothing() {
	b.T.Helper()
	if n := len(b.Slack.Calls("chat.postEphemeral")); n != 0 {
		b.T.Fatalf("%d private notes", n)
	}
}

func TestWhatIsMeantForTheBotStartsARun(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-1", "REP-2", "REP-3")
	b := newBench(t)
	b.silentOn("thanks", 0)
	root := b.finished("42 orders")
	question := b.Say(rig.Colleague, root, "and for May? STUB_REPLY 17 orders")
	b.Posted(root, "17 orders")
	b.until(question, "done")
	if got := b.startedBy(question); len(got) != 1 || got[0].User != rig.Colleague || got[0].Kind != run.Reply {
		t.Fatalf("the runs of the colleague's message: %+v", got)
	}
	thread := b.decisions(1)[0].AllText()
	want := "Thread, oldest first (the last 2 messages before the newest):\n[Colleague A] @Assistant STUB_REPLY 42 orders\n[Assistant] 42 orders\n\nNewest message, from Writer:\nand for May?"
	if !strings.HasPrefix(thread, want) {
		t.Errorf("the model that decides reads\n%s\nwant\n%s", thread, want)
	}
	for _, who := range []string{rig.Requester, rig.Colleague} {
		b.startsNothing(b.Say(who, root, "thanks, that helps"), "thanks")
	}
	b.toldNothing()
	b.Must(rig.Choose(t.Context(), b.Settings, rig.Channel, func(c *settings.Choices) { c.AutoReplies = false }))
	before := len(b.model.Decisions())
	b.startsNothing(b.Say(rig.Requester, root, "and for June?"), "a message where automatic replies are off")
	if n := len(b.model.Decisions()); n != before {
		t.Errorf("a model decided where automatic replies are off")
	}
}

func TestNoModelWhereNothingIsToBeJudged(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-4")
	b := newBench(t)
	root := b.finished("done")
	files := func(who string) string {
		return b.Slack.Send(fakeslack.Draft{User: who, Channel: rig.Channel, Thread: root, Files: []fakeslack.File{{Name: "a.txt", MIME: "text/plain", Data: []byte("x")}}})
	}
	b.Say(rig.Requester, root, "status")
	b.Told(rig.Requester, "I’m not working")
	b.startsNothing(b.Say(rig.Requester, root, "!help"), "a command without a mention")
	b.startsNothing(b.Say(rig.Colleague, root, "retry"), "a control word of a colleague")
	b.startsNothing(files(rig.Colleague), "a file of a colleague")
	sent := files(rig.Requester)
	b.until(sent, "done")
	b.model.SetScript(ask())
	asked := b.Mention(rig.Requester, root, "deploy?")
	b.until(asked, "waiting")
	b.startsNothing(b.Say(rig.Colleague, root, "why?"), "a remark while a question waits")
	b.Say(rig.Requester, root, "staging")
	b.Posted(root, "User answered: staging")
	b.until(asked, "done")
	b.model.SetScript(nil)
	b.Mention(rig.Requester, root, "!mute")
	b.Posted(root, "Muted in this thread")
	b.startsNothing(b.Say(rig.Requester, root, "and now?"), "a message in a muted thread")
	if got := b.model.Decisions(); len(got) != 0 {
		t.Errorf("a model decided about %q", newest(got[0]))
	}
}

func TestWhileARunWorksAMessageIsJudgedFirst(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-5", "CTL-16", "CTL-35")
	b := newBench(t)
	b.silentOn("lunch", 0)
	root := b.finished("first")
	resume := b.model.Pause()
	working := b.Say(rig.Requester, root, "STUB_REPLY second")
	b.requests(2)
	remark := b.Say(rig.Requester, root, "lunch?")
	b.startsNothing(b.Say(rig.Colleague, root, "lunch at one"), "a remark of a colleague")
	question := b.Say(rig.Colleague, root, "STUB_REPLY third")
	b.decisions(4)
	b.handled()
	if s := b.state(working); s != "working" {
		t.Fatalf("the first run is already %s", s)
	}
	if got := b.startedBy(question); len(got) != 1 || got[0].State != "queued" {
		t.Fatalf("the colleague's question: %+v", got)
	}
	resume()
	if text := b.Posted(root, "second").Plain(); strings.Contains(text, "arrived after I finished") {
		t.Errorf("a remark corrected the run: %s", text)
	}
	b.Posted(root, "third")
	if m, _ := b.Slack.Message(rig.Channel, remark); len(m.Reactions["eyes"]) != 0 {
		t.Error("👀 on a remark")
	}
	b.until(question, "done")
	b.model.Pause()
	b.Mention(rig.Requester, root, "STUB_REPLY fourth")
	b.requests(4)
	b.Say(rig.Requester, root, "lunch now?")
	b.handled()
	b.toldNothing()
}

func TestAnApprovalNeedsAReplyToTheBot(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-6")
	for name, c := range map[string]struct {
		approval bool
		text     string
		taken    bool
	}{
		"to a colleague":             {true, "<@" + rig.Colleague + "> is this fine?", false},
		"to a group":                 {true, "is this fine, <!subteam^S0E2E00001>?", false},
		"quotes a colleague":         {true, "&gt; <@" + rig.Colleague + "> wrote this\nyes", true},
		"to nobody":                  {true, "yes", true},
		"a person is the answer":     {false, "<@" + rig.Colleague + ">", true},
		"a person in the last line":  {true, "yes\n<@" + rig.Colleague + "> look", false},
		"by an app for a person too": {true, "yes *Sent using* <@U0E2EAPP01|App>", true},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			b := newBench(t, tool.Asking(tool.Spec{Name: "propose", Input: schema.Object()},
				func(context.Context, tool.Request, struct{}) (*tool.Question, error) {
					return &tool.Question{Text: "Shall I?", Approval: c.approval}, nil
				}, func(_ context.Context, r tool.Request, _ struct{}) (tool.Result, error) {
					return tool.Result{Text: "heard " + r.Answer.Text}, nil
				}))
			root := b.Mention(rig.Requester, "", "STUB_TOOL propose {}")
			b.until(root, "waiting")
			b.Say(rig.Requester, root, c.text)
			if c.taken {
				b.Posted(root, "STUB_TOOL_RESULT heard")
				return
			}
			b.never("the reply was taken as an answer", func() bool { return b.state(root) != "waiting" })
			b.toldNothing()
		})
	}
}

func TestNewMessagesInAChannel(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-7", "REP-8")
	b := newBench(t)
	b.startsNothing(b.Say(rig.Colleague, "", "STUB_REPLY no"), "a new message where they are off")
	b.answersNewMessages("Answer questions about orders.")
	b.silentOn("announce", 0)
	question := b.Say(rig.Colleague, "", "How many orders? cc <@"+rig.Requester+">\nSTUB_REPLY 42")
	b.Posted(question, "42")
	if got := b.startedBy(question); len(got) != 1 || got[0].User != rig.Colleague || got[0].Kind != run.NewMessage {
		t.Fatalf("the runs of the question: %+v", got)
	}
	decision := b.decisions(1)[0]
	want := "Channel: #alerts\n\n<channel_instructions>\nAnswer questions about orders.\n</channel_instructions>\n\n<message>\nHow many orders? cc @someone\n  STUB_REPLY 42\n</message>"
	if got := decision.AllText(); got != want {
		t.Errorf("the model that decides reads\n%s\nwant\n%s", got, want)
	}
	if !strings.Contains(decision.SystemText(), "A person wrote the message below") {
		t.Error("the model is not told that a person wrote the message")
	}
	b.startsNothing(b.Say(rig.Colleague, "", "I announce a deployment"), "an announcement")
	file := b.Slack.Send(fakeslack.Draft{User: rig.Colleague, Channel: rig.Channel, Files: []fakeslack.File{{Name: "a.txt", MIME: "text/plain", Data: []byte("x")}}})
	b.until(file, "done")
	if got := newest(b.decisions(3)[2]); got != "Attached files: 1\n</message>" {
		t.Errorf("of a message with only a file the model reads %q", got)
	}
	b.until(b.Say(rig.Colleague, "", "status"), "done")
	before := len(b.model.Decisions())
	for _, text := range []string{"<@" + rig.Requester + "> is this fine?", "  <!subteam^S0E2E00001|@team> the deployment is done", "!help"} {
		b.startsNothing(b.Say(rig.Colleague, "", text), text)
	}
	if n := len(b.model.Decisions()); n != before {
		t.Error("a model decided about a message to somebody else")
	}
	b.toldNothing()
}

func TestAlerts(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-9", "REP-17")
	b := newBench(t, lookup())
	b.answersNewMessages("")
	b.trust(alerts)
	b.silentOn("acknowledged", 0)
	alert := b.Slack.Send(fakeslack.Draft{BotID: alerts, BotName: "Alerts", Channel: rig.Channel, Text: "<!subteam^S0E2E00001|@team> alert", Attachments: json.RawMessage(`[{"text":"Checkout is down\nSTUB_REPLY look at the queue"}]`)})
	b.Posted(alert, "look at the queue")
	if got := b.startedBy(alert); len(got) != 1 || got[0].User != alerts || got[0].Kind != run.Alert {
		t.Fatalf("the runs of the alert: %+v", got)
	}
	if !strings.Contains(b.decisions(1)[0].SystemText(), "that an app posted") {
		t.Error("the model is not told that an app wrote the message")
	}
	if !strings.Contains(newest(b.decisions(1)[0]), "Checkout is down") {
		t.Error("the model does not read the alert itself")
	}
	if b.requests(1)[0].HasTool("ask_user") {
		t.Error("the run can ask, and nobody could answer")
	}
	b.startsNothing(b.app(alerts, "", "Somebody acknowledged alert: Checkout is down"), "a status update")
	for text, want := range map[string]string{"STUB_LENGTH": "output limit before I could finish.", "STUB_SILENT": "I stopped before writing an answer."} {
		root := b.app(alerts, "", text)
		notice := b.Posted(root, want)
		b.until(root, "done")
		if n := len(b.Own(root)); n != 1 || rig.Labels(notice.Buttons()) != "Try again, Helpful, Not helpful" || !strings.Contains(notice.Plain(), "reply `continue`") {
			t.Errorf("after %s the thread has %d messages, the last with %s", text, n, notice.Plain())
		}
		b.Mention(rig.Colleague, root, "again STUB_REPLY looked at it")
		b.Posted(root, "looked at it")
	}
	held := b.app(alerts, "", "STUB_HOLD 60")
	b.until(held, "working")
	b.Mention(rig.Requester, held, "stop")
	b.Posted(held, "Stopped by <@"+rig.Requester+">.")
}

func TestTheEndOfAnAlert(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-66")
	const over = "Recovered: prod | shop.app | Queue is slow"
	b := newBench(t, lookup())
	b.answersNewMessages("")
	b.trust(alerts)
	b.silentOn("Recovered: ", 0)
	b.startsNothing(b.app(alerts, "", over), "the end of an alert")
	told := b.decisions(1)[0].SystemText()
	_, silent, _ := strings.Cut(told, "Answer \"silent\" when it is not:\n")
	silent, after, _ := strings.Cut(silent, "\n\n")
	if !slices.ContainsFunc(strings.Split(silent, "\n"), func(entry string) bool {
		return strings.HasPrefix(entry, "- it only reports the end of an alert: ") && strings.Contains(entry, "has recovered or is resolved") &&
			strings.Contains(entry, "also when the message repeats the problem") && strings.Contains(entry, "only mentioned further down does not count")
	}) {
		t.Errorf("the end of an alert is not among what gets no answer:\n%s", silent)
	}
	if !strings.Contains(after, "they outweigh the lists above") {
		t.Errorf("the instructions of the channel do not come first:\n%s", after)
	}
	b.model.Judge(nil)
	b.Posted(b.app(alerts, "", over+"\nSTUB_REPLY it was the importer"), "it was the importer")
}

func TestWhatIsNoMessage(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-10", "REP-11")
	b := newBench(t)
	b.answersNewMessages("")
	root := b.finished("fine")
	b.model.Judge(func(fakemodel.Request) *fakemodel.Reply { return fakemodel.Verdict(false) })
	remark := b.Say(rig.Requester, "", "a remark")
	b.decisions(1)
	b.model.Judge(nil)
	b.Slack.Edit(rig.Channel, remark, "How many orders are there?")
	b.Slack.Join(rig.Channel, "U0E2EP0009", "")
	b.app("B0E2EOTHER", "", "Checkout is down")
	b.app("B0E2EOTHER", root, "Why?")
	b.app("B0E2EOTHER", "", "<@"+fakeslack.BotUser+"> look")
	b.Slack.Send(fakeslack.Draft{User: fakeslack.BotUser, BotID: fakeslack.BotID, Channel: rig.Channel, Text: "my own"})
	b.never("something else started a run", func() bool { return len(b.model.Requests()) != 1 || len(b.model.Decisions()) != 1 })
	b.toldNothing()
	forwarded := b.Slack.Send(fakeslack.Draft{User: rig.Colleague, Channel: rig.Channel, Text: "FYI", Attachments: json.RawMessage(`[{"is_share":true,"author_id":"U0E2EP0001","text":"<@` + fakeslack.BotUser + `> look"}]`)})
	b.until(forwarded, "done")
	if got := b.startedBy(forwarded); got[0].Kind != run.NewMessage {
		t.Errorf("a forwarded mention counts as %s", got[0].Kind)
	}
}

func TestATrustedBotUsesTheBot(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-11", "REP-13", "REP-14")
	b := newBench(t, change(func() {}))
	b.trust(alerts)
	root := b.app(alerts, "", "<@"+fakeslack.BotUser+"> STUB_REPLY for the app")
	b.Posted(root, "for the app")
	b.until(root, "done")
	if got := b.startedBy(root); got[0].User != alerts || got[0].Kind != run.BotMention {
		t.Fatalf("the run of the app: %+v", got)
	}
	reply := b.Slack.Send(fakeslack.Draft{User: "U0E2EAPP01", BotID: alerts, Channel: rig.Channel, Thread: root, Text: "STUB_REPLY once more"})
	b.Posted(root, "once more")
	if got := b.startedBy(reply); got[0].User != alerts || got[0].Kind != run.Reply {
		t.Fatalf("the run of its reply: %+v", got)
	}
	b.until(reply, "done")
	if requests := b.model.Requests(); !requests[0].HasTool("change") || requests[1].HasTool("change") {
		t.Error("only the mention may change something")
	}
	if text := b.model.Requests()[0].AllText(); strings.Contains(text, "Requester:") {
		t.Errorf("the model is told to answer an app: %s", text)
	}
	b.app(alerts, root, "<@"+fakeslack.BotUser+"> !help")
	b.app(alerts, root, "<@"+fakeslack.BotUser+"> stop")
	held := b.app(alerts, root, "<@"+fakeslack.BotUser+"> STUB_HOLD 60")
	b.until(held, "working")
	b.app(alerts, root, "stop")
	b.Posted(root, "Stopped by an app.")
	b.until(held, "done")
	b.app(alerts, root, "<@"+fakeslack.BotUser+"> !fork go on")
	b.Mention(rig.Requester, root, "!mute")
	b.Posted(root, "Muted in this thread")
	b.startsNothing(b.app(alerts, root, "<@"+fakeslack.BotUser+"> look again"), "its mention in a muted thread")
	if n := b.Count("select count(*) from conversations where muted"); n != 1 {
		t.Error("its mention ended the mute")
	}
	b.toldNothing()
	for _, m := range b.Slack.Channel(rig.Channel) {
		if m.FromApp() && (strings.Contains(m.Plain(), alerts) || m.ThreadTS == "") {
			t.Errorf("the bot says %s", m.Plain())
		}
	}
}

func TestAPersonWhoWritesThroughATrustedApp(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-11")
	b := newBench(t)
	send := func() string {
		return b.Slack.Send(fakeslack.Draft{User: rig.Requester, BotID: alerts, Channel: rig.Channel, Text: "<@" + fakeslack.BotUser + "> STUB_REPLY hello"})
	}
	b.startsNothing(send(), "a message through an app nobody trusts")
	b.trust(alerts)
	root := send()
	b.Posted(root, "hello")
	if got := b.startedBy(root); got[0].User != rig.Requester || got[0].Kind != run.Mention {
		t.Errorf("the run: %+v", got)
	}
}

func TestTrustIsCheckedWhileARunWorks(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-12")
	var calls atomic.Int32
	b := newBench(t, tool.New(tool.Spec{Name: "lookup", Input: schema.Object()}, func(context.Context, tool.Request, struct{}) (tool.Result, error) {
		calls.Add(1)
		return tool.Result{Text: "found"}, nil
	}))
	b.trust(alerts)
	b.model.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
		switch len(r.Messages) {
		case 1:
		case 3:
			b.trust()
		default:
			return fakemodel.Text("late")
		}
		return fakemodel.Tool("lookup", struct{}{})
	})
	root := b.app(alerts, "", "<@"+fakeslack.BotUser+"> look")
	b.until(root, "done")
	if n := calls.Load(); n != 1 || len(b.Own(root)) != 0 {
		t.Errorf("%d calls and %d posts", n, len(b.Own(root)))
	}
	b.trust(alerts)
	b.model.SetScript(func(fakemodel.Request) *fakemodel.Reply {
		b.trust()
		return fakemodel.Text("late")
	})
	late := b.app(alerts, "", "<@"+fakeslack.BotUser+"> look")
	b.until(late, "done")
	if own := b.Own(late); len(own) != 0 {
		t.Errorf("posted for a bot nobody trusts: %s", own[0].Plain())
	}
}

func TestWhatNobodyAskedForChangesNothing(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-14")
	b := newBench(t, lookup(), change(func() {}))
	b.answersNewMessages("")
	b.trust(alerts)
	b.Say(rig.Requester, "", "How many orders?")
	b.requests(1)
	b.app(alerts, "", "Checkout is down")
	for _, r := range b.requests(2) {
		if r.HasTool("change") || !r.HasTool("lookup") {
			t.Errorf("the tools for %s: %v", r.AllText(), r.Tools)
		}
	}
}

const left = "The message before this request was left without an answer because this request came in"

func TestAMentionTakesThePlace(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-15")
	t.Run("of a run that works", func(t *testing.T) {
		b := newBench(t, lookup())
		root := b.finished("first")
		b.model.SetScript(inTurn(fakemodel.Tool("lookup", struct{}{}), &fakemodel.Reply{Content: fakemodel.Text("too late").Content, StopReason: "end_turn", Hold: time.Minute}))
		reply := b.Say(rig.Colleague, root, "how many orders?")
		b.requests(3)
		queued := b.Say(rig.Requester, root, "and refunds?")
		b.until(queued, "queued")
		mention := b.Mention(rig.Requester, root, "STUB_REPLY here")
		b.Posted(root, "here")
		for _, ts := range []string{reply, queued} {
			if got := b.startedBy(ts); len(got) != 1 || got[0].State != "done" || got[0].Outcome != "replaced" {
				t.Errorf("the run nobody asked for: %+v", got)
			}
		}
		requests := b.requests(4)
		if text := requests[3].AllText(); !rig.Has(text, "how many orders?", "found", "and refunds?", left) {
			t.Errorf("the model reads %s", text)
		}
		b.until(mention, "done")
		b.Mention(rig.Requester, root, "STUB_REPLY next")
		b.Posted(root, "next")
		last := b.requests(5)[4]
		for _, block := range last.Blocks(len(last.Messages) - 1) {
			if strings.Contains(block.Text, left) {
				t.Error("the note comes back with every request")
			}
		}
		if n := len(b.Own(root)); n != 3 {
			t.Errorf("%d posts", n)
		}
	})
	t.Run("of an answer that Slack does not take", func(t *testing.T) {
		b := newBench(t)
		root := b.finished("first")
		b.Slack.SetFault(func(method string, p url.Values) *fakeslack.Fault {
			if method == "chat.postMessage" && strings.Contains(p.Get("text")+p.Get("blocks"), "stuck") {
				return &fakeslack.Fault{Status: 503}
			}
			return nil
		})
		reply := b.Say(rig.Requester, root, "STUB_REPLY stuck")
		b.until(reply, "answered")
		mention := b.Mention(rig.Requester, root, "STUB_REPLY here")
		b.Posted(root, "here")
		b.until(mention, "done")
		if got := b.startedBy(reply); got[0].Outcome != "replaced" {
			t.Errorf("the run whose answer is stuck: %+v", got)
		}
		requests := b.model.Requests()
		if text := requests[len(requests)-1].AllText(); !strings.Contains(text, left) {
			t.Errorf("the model reads %s", text)
		}
	})
	t.Run("but not of an answer that is on its way to Slack", func(t *testing.T) {
		b := newBench(t)
		root := b.finished("first")
		arrives, shown := make(chan struct{}), make(chan struct{})
		arrive, show := sync.OnceFunc(func() { close(arrives) }), sync.OnceFunc(func() { close(shown) })
		t.Cleanup(func() { arrive(); show() })
		var looks atomic.Int32
		b.Slack.SetFault(func(method string, p url.Values) *fakeslack.Fault {
			switch {
			case method == "chat.postMessage" && strings.Contains(p.Get("text"), "second"):
				return &fakeslack.Fault{Hold: arrives, Deaf: true}
			case method == "conversations.replies" && p.Get("limit") == "200" && p.Get("latest") == "" && looks.Add(1) == 2:
				return &fakeslack.Fault{Hold: shown}
			}
			return nil
		})
		reply := b.Say(rig.Requester, root, "STUB_REPLY second")
		rig.Eventually(t, "the post", func() bool { return len(b.Slack.Calls("chat.postMessage")) == 2 })
		mention := b.Mention(rig.Requester, root, "STUB_REPLY third")
		rig.Eventually(t, "a look for the post", func() bool { return looks.Load() > 0 })
		arrive()
		b.Posted(root, "second")
		show()
		b.Posted(root, "third")
		b.until(mention, "done")
		if got := b.startedBy(reply); got[0].Outcome != "answer" {
			t.Errorf("the run whose answer was on its way: %+v", got)
		}
		requests := b.model.Requests()
		if strings.Contains(requests[len(requests)-1].AllText(), left) {
			t.Error("the model is told that the answer was not posted")
		}
	})
	t.Run("nor of a ready answer or for an app", func(t *testing.T) {
		b := newBench(t)
		b.trust(alerts)
		root := b.finished("first")
		resume := b.model.Pause()
		reply := b.Say(rig.Requester, root, "STUB_REPLY second")
		b.requests(2)
		b.app(alerts, root, "<@"+fakeslack.BotUser+"> STUB_REPLY third")
		b.handled()
		resume()
		b.Posted(root, "second")
		b.Posted(root, "third")
		if got := b.startedBy(reply); got[0].Outcome != "answer" {
			t.Errorf("the run: %+v", got)
		}
	})
}

func TestMentionsKeepTheirPlaces(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-16")
	b := newBench(t)
	b.answersNewMessages("")
	held := make(chan struct{})
	release := sync.OnceFunc(func() { close(held) })
	t.Cleanup(release)
	b.model.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
		if strings.Contains(r.AllText(), "wait") {
			<-held
		}
		return nil
	})
	for i := range 10 {
		b.Say(rig.Colleague, "", fmt.Sprintf("wait %d", i))
	}
	b.requests(8)
	b.never("a ninth run works", func() bool { return len(b.model.Requests()) > 8 })
	root := b.Mention(rig.Requester, "", "STUB_REPLY at once")
	b.Posted(root, "at once")
	release()
	b.requests(11)
}

func TestADecisionHoldsUpNothing(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-18", "REP-21")
	b := newBench(t)
	root := b.finished("first")
	decide := b.undecidedOn("a slow one")
	slow := b.Say(rig.Requester, root, "a slow one")
	b.decisions(1)
	b.Say(rig.Requester, root, "status")
	b.Told(rig.Requester, "I’m not working")
	mention := b.Mention(rig.Colleague, root, "STUB_REPLY second")
	b.Posted(root, "second")
	if n := b.Count("select count(*) from slack_events where handled_at is null"); n != 1 {
		t.Fatalf("%d open events; the decision should still be open", n)
	}
	decide()
	b.until(mention, "done")
	b.startsNothing(slow, "a message that a later request has read")
	if text := b.model.Requests()[1].AllText(); !strings.Contains(text, "a slow one") {
		t.Errorf("the later request does not read the message: %s", text)
	}
}

func (b *bench) undecidedOn(words string) (decide func()) {
	held := make(chan struct{})
	decide = sync.OnceFunc(func() { close(held) })
	b.T.Cleanup(decide)
	b.model.Judge(func(r fakemodel.Request) *fakemodel.Reply {
		if strings.Contains(newest(r), words) {
			<-held
		}
		return fakemodel.Verdict(true)
	})
	return decide
}

func (b *bench) othersHandled() {
	b.T.Helper()
	rig.Eventually(b.T, "the handling of all messages that need no decision", func() bool {
		return b.Slack.Unacknowledged() == 0 && b.Count("select count(*) from slack_events where handled_at is null and lane not like 'new:%' and lane not like 'reply:%'") == 0
	})
}

func TestALaterRequestHasReadTheMessage(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-21")
	const long = "STUB_HOLD 60\nSTUB_REPLY later"
	for name, c := range map[string]struct {
		fresh bool
		runs  int
		then  func(b *bench, root, slow string)
	}{
		"the writer's mention": {false, 0, func(b *bench, root, _ string) {
			b.until(b.Mention(rig.Requester, root, long), "working")
		}},
		"the writer's mention below a new message": {true, 0, func(b *bench, _, slow string) {
			b.until(b.Mention(rig.Requester, slow, long), "working")
		}},
		"the writer's next reply": {false, 0, func(b *bench, root, _ string) {
			b.until(b.Say(rig.Requester, root, long), "working")
		}},
		"a mention that asks something": {false, 0, func(b *bench, root, _ string) {
			b.until(b.Mention(rig.Requester, root, "STUB_ASK Which one?"), "waiting")
		}},
		"an answer that is tried again": {false, 0, func(b *bench, root, _ string) {
			offer := b.offered(rig.Colleague, b.Own(root)[0], "wrong", "")
			b.model.Pause()
			b.take(rig.Colleague, offer, "Try again")
			b.requests(2)
		}},
		"a repair of a merge request": {false, 1, func(b *bench, root, _ string) {
			b.Must(b.DB.Tx(context.Background(), func(tx pgx.Tx) error {
				in := access.Subject{Team: fakeslack.TeamID, Channel: rig.Channel, Thread: root, User: rig.Requester, Source: root}
				_, _, err := run.Accept(context.Background(), tx, run.Start{Subject: in, EventKey: "repair", Kind: run.Repair, Text: "repair it"})
				return err
			}))
		}},
		"a mention that an edit added": {false, 1, func(b *bench, _, slow string) {
			b.Slack.Edit(rig.Channel, slow, "<@"+fakeslack.BotUser+"> a slow one "+long)
			b.Slack.RepeatMention(rig.Channel, slow)
			b.until(slow, "working")
		}},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			b := newBench(t)
			b.answersNewMessages("")
			decide := b.undecidedOn("a slow one")
			root := b.finished("first")
			if c.fresh {
				root = ""
			}
			slow := b.Say(rig.Requester, root, "a slow one")
			b.decisions(1)
			c.then(b, root, slow)
			told := len(b.Slack.Calls("chat.postEphemeral"))
			decide()
			b.handled()
			if got := b.startedBy(slow); len(got) != c.runs {
				t.Errorf("the runs of the message: %+v", got)
			}
			if n := b.Count("select count(*) from corrections"); n != 0 {
				t.Errorf("%d corrections by a message that was read already", n)
			}
			if n := len(b.Slack.Calls("chat.postEphemeral")); n != told {
				t.Errorf("%d private notes", n-told)
			}
		})
	}
}

func TestCorrectionsThatOvertakeEachOther(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-32")
	b := newBench(t, lookup())
	root := b.finished("first")
	decide := b.undecidedOn("for March")
	held := []chan struct{}{make(chan struct{}), make(chan struct{})}
	var release []func()
	for _, hold := range held {
		release = append(release, sync.OnceFunc(func() { close(hold) }))
		t.Cleanup(release[len(release)-1])
	}
	step := 0
	b.model.SetScript(func(fakemodel.Request) *fakemodel.Reply {
		if step++; step > 2 {
			return fakemodel.Text("second")
		}
		<-held[step-1]
		return fakemodel.Tool("lookup", struct{}{})
	})
	corrected := func(n int) {
		t.Helper()
		rig.Eventually(t, "the correction", func() bool { return b.Count("select count(*) from corrections") == n })
	}
	b.until(b.Say(rig.Requester, root, "how many orders?"), "working")
	b.Say(rig.Requester, root, "for March")
	b.decisions(2)
	b.Say(rig.Requester, root, "no, for April")
	corrected(1)
	release[0]()
	b.requests(3)
	decide()
	corrected(2)
	release[1]()
	b.Posted(root, "second")
	requests := b.model.Requests()
	if got := newestBlock(requests[2]); got != prefix+"\n\nno, for April" {
		t.Errorf("first the model reads %q", got)
	}
	want := "The requester sent this while you were working, but before the message of theirs that you read last. Take it into account from now on; where it conflicts with the request, it wins; where it conflicts with that later message, the later one wins:\n\nfor March"
	if got := newestBlock(requests[3]); got != want {
		t.Errorf("then the model reads %q", got)
	}
}

func TestWhatHoldsAfterTheDecisionCounts(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-19")
	change := func(edit func(*settings.Choices)) func(b *bench, root, ts string) {
		return func(b *bench, _, _ string) {
			b.Must(rig.Choose(context.Background(), b.Settings, rig.Channel, edit))
		}
	}
	for name, c := range map[string]struct {
		fresh bool
		then  func(b *bench, root, ts string)
	}{
		"automatic replies off": {false, change(func(c *settings.Choices) { c.AutoReplies = false })},
		"new messages off":      {true, change(func(c *settings.Choices) { c.NewThreads = false })},
		"channel off": {false, func(b *bench, _, _ string) {
			b.Must(b.Settings.TurnOff(context.Background(), rig.Actor, fakeslack.TeamID, rig.Channel))
		}},
		"muted": {false, func(b *bench, root, _ string) {
			b.Mention(rig.Colleague, root, "!mute")
			b.Posted(root, "Muted in this thread")
		}},
		"deleted":             {false, func(b *bench, _, ts string) { b.Slack.Delete(rig.Channel, ts) }},
		"new message deleted": {true, func(b *bench, _, ts string) { b.Slack.Delete(rig.Channel, ts) }},
		"writer gone": {true, func(b *bench, _, _ string) {
			b.Slack.SetMembers(rig.Channel, fakeslack.BotUser, rig.Requester)
			b.Clock.Advance(2 * time.Minute)
		}},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			b := newBench(t)
			b.answersNewMessages("")
			decide := b.undecidedOn("How many orders?")
			root := b.finished("first")
			thread := root
			if c.fresh {
				thread = ""
			}
			ts := b.Say(rig.Colleague, thread, "How many orders?")
			b.decisions(1)
			c.then(b, root, ts)
			b.othersHandled()
			decide()
			b.startsNothing(ts, "a message")
			if n := len(b.model.Decisions()); n != 1 {
				t.Errorf("%d decisions", n)
			}
		})
	}
}

func TestStopAndCancelEndADecision(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-20")
	for name, c := range map[string]struct {
		fresh   bool
		who     string
		text    string
		dropped bool
	}{
		"stop":                         {false, rig.Colleague, "stop", true},
		"stop by mention":              {false, rig.Colleague, "<@" + fakeslack.BotUser + "> stop", true},
		"stop below a new message":     {true, rig.Colleague, "stop", true},
		"cancel":                       {false, rig.Requester, "cancel", true},
		"cancel by mention":            {false, rig.Requester, "<@" + fakeslack.BotUser + "> cancel", true},
		"cancel below a new message":   {true, rig.Requester, "cancel", true},
		"cancel by somebody else":      {false, rig.Colleague, "<@" + fakeslack.BotUser + "> cancel", false},
		"cancel by somebody else, new": {true, rig.Colleague, "cancel", false},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			b := newBench(t)
			b.answersNewMessages("")
			decide := b.undecidedOn("How many orders?")
			thread := ""
			if !c.fresh {
				thread = b.finished("first")
			}
			ts := b.Say(rig.Requester, thread, "How many orders? STUB_REPLY 42")
			b.decisions(1)
			if thread == "" {
				thread = ts
			}
			b.Say(c.who, thread, c.text)
			if c.dropped {
				b.Told(c.who, "Stopped.")
			}
			b.othersHandled()
			decide()
			if !c.dropped {
				b.Posted(thread, "42")
				return
			}
			b.startsNothing(ts, "the message")
		})
	}
}

func TestADecisionSurvivesARestart(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-22")
	b := newBench(t)
	b.answersNewMessages("")
	root := b.finished("first")
	b.silentOn("nothing", 3*time.Second)
	reply, fresh := b.Say(rig.Requester, root, "STUB_REPLY second"), b.Say(rig.Requester, "", "STUB_REPLY third")
	b.decisions(2)
	b.stop()
	b.silentOn("nothing", 0)
	b.start(run.Standard)
	b.Posted(root, "second")
	b.Posted(fresh, "third")
	b.Slack.Redeliver()
	b.never("a message started two runs", func() bool { return len(b.startedBy(reply)) != 1 || len(b.startedBy(fresh)) != 1 })
}

func TestTheMessageBelowANewOne(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-1", "CTL-16")
	const question, second = "How many orders? STUB_REPLY 42", "and refunds? STUB_REPLY 17"
	corrected := func(b *bench) {
		rig.Eventually(b.T, "the correction", func() bool { return b.Count("select count(*) from corrections") == 1 })
	}
	for name, c := range map[string]struct {
		order     func(b *bench) (fresh, below string)
		answers   []string
		runs      []int
		corrected int
	}{
		"before it is decided": {func(b *bench) (fresh, below string) {
			resume := b.model.Pause()
			b.T.Cleanup(resume)
			decide := b.undecidedOn("How many orders?")
			fresh = b.Say(rig.Requester, "", question)
			b.decisions(1)
			below = b.Say(rig.Requester, fresh, second)
			rig.Eventually(b.T, "the message below waits for the decision", func() bool {
				return b.Count("select count(*) from slack_events where id like 'reply:%' and lane like 'new:%'") == 1
			})
			decide()
			corrected(b)
			resume()
			return fresh, below
		}, []string{"17"}, []int{1, 0}, 1},
		"before its run asks the model": {func(b *bench) (fresh, below string) {
			held, reached := make(chan struct{}), make(chan struct{}, 1)
			resume := b.model.Pause()
			release := sync.OnceFunc(func() { close(held); resume() })
			b.T.Cleanup(release)
			b.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
				if method != "users.info" {
					return nil
				}
				select {
				case reached <- struct{}{}:
				default:
				}
				return &fakeslack.Fault{Hold: held}
			})
			fresh = b.Say(rig.Requester, "", question)
			rig.Eventually(b.T, "the run that prepares its request", func() bool { return len(reached) == 1 })
			below = b.Say(rig.Requester, fresh, second)
			corrected(b)
			release()
			return fresh, below
		}, []string{"17"}, []int{1, 0}, 1},
		"while the model answers": {func(b *bench) (fresh, below string) {
			resume := b.model.Pause()
			b.T.Cleanup(resume)
			fresh = b.Say(rig.Requester, "", question)
			b.requests(1)
			below = b.Say(rig.Requester, fresh, second)
			corrected(b)
			resume()
			return fresh, below
		}, []string{"17"}, []int{1, 0}, 1},
		"after the answer": {func(b *bench) (fresh, below string) {
			fresh = b.Say(rig.Requester, "", question)
			b.Posted(fresh, "42")
			b.until(fresh, "done")
			return fresh, b.Say(rig.Requester, fresh, second)
		}, []string{"42", "17"}, []int{1, 1}, 0},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			b := newBench(t)
			b.answersNewMessages("")
			b.silentOn("nothing", 0)
			fresh, below := c.order(b)
			answers := func() (texts []string) {
				for _, m := range b.Own(fresh) {
					texts = append(texts, m.Text)
				}
				return texts
			}
			rig.Eventually(t, "the answer to the message below", func() bool { return slices.Contains(answers(), "17") })
			b.handled()
			if got := answers(); !slices.Equal(got, c.answers) {
				t.Errorf("the bot answers %q, want %q", got, c.answers)
			}
			if got := []int{len(b.startedBy(fresh)), len(b.startedBy(below))}; !slices.Equal(got, c.runs) {
				t.Errorf("the new message and the one below it started %v runs, want %v", got, c.runs)
			}
			if got := b.Count("select count(*) from corrections where source_ts = $1 and read", below); got != c.corrected {
				t.Errorf("the run read %d corrections, want %d", got, c.corrected)
			}
			requests := b.model.Requests()
			if text := requests[len(requests)-1].AllText(); !strings.Contains(text, "How many orders?") || !strings.Contains(text, "and refunds?") {
				t.Errorf("the model does not know both messages: %s", text)
			}
		})
	}
}

func TestWithoutAVerdict(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-23", "REP-24")
	broken := map[string]*fakemodel.Reply{
		"the model fails":         {Status: 500},
		"the model is slow":       {Content: fakemodel.Verdict(true).Content, StopReason: "end_turn", Hold: 6 * time.Second},
		"the model says nonsense": fakemodel.Text(`{"verdict":"maybe"}`),
	}
	for name, reply := range broken {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			b := newBench(t)
			b.answersNewMessages("")
			b.trust(alerts)
			root := b.finished("first")
			b.model.Judge(func(fakemodel.Request) *fakemodel.Reply { return reply })
			fresh, below := b.Say(rig.Requester, "", "How many orders?"), b.Say(rig.Requester, root, "and refunds?")
			alert := b.app(alerts, "", "Checkout is down STUB_REPLY look at the queue")
			mention := b.Mention(rig.Colleague, "", "STUB_REPLY a mention works")
			b.Posted(mention, "a mention works")
			b.Posted(alert, "look at the queue")
			b.startsNothing(fresh, "a new message without a verdict")
			b.startsNothing(below, "a reply without a verdict")
			b.toldNothing()
		})
	}
	t.Run("Slack does not give the thread", func(t *testing.T) {
		b := newBench(t)
		root := b.finished("first")
		b.Slack.SetFault(func(method string, p url.Values) *fakeslack.Fault {
			if method == "conversations.replies" && p.Get("limit") == "200" {
				return &fakeslack.Fault{Error: "internal_error"}
			}
			return nil
		})
		b.startsNothing(b.Say(rig.Requester, root, "and refunds?"), "a reply whose thread nobody knows")
		if n := len(b.model.Decisions()); n != 0 {
			t.Errorf("%d decisions without the thread", n)
		}
	})
	t.Run("Slack does not confirm the access", func(t *testing.T) {
		b := newBench(t)
		b.answersNewMessages("")
		b.trust(alerts)
		failures := 0
		b.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
			if method != "conversations.info" || failures == 3 {
				return nil
			}
			failures++
			return &fakeslack.Fault{Error: "internal_error"}
		})
		alert := b.app(alerts, "", "Checkout is down STUB_REPLY look at the queue")
		b.Posted(alert, "look at the queue")
	})
}

func TestOnlyTheEndOfALongThreadIsRead(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-26")
	b := newBench(t)
	root := b.finished("opening words")
	var asked []string
	for i := range 4 {
		ts := b.Mention(rig.Requester, root, fmt.Sprintf("STUB_REPLY answer %d", i))
		b.Posted(root, fmt.Sprintf("answer %d", i))
		b.until(ts, "done")
		asked = append(asked, ts)
	}
	before := len(b.Slack.Calls("conversations.replies"))
	b.model.Judge(func(fakemodel.Request) *fakemodel.Reply { return fakemodel.Verdict(false) })
	b.Say(rig.Requester, root, "thanks")
	thread := b.decisions(1)[0].AllText()
	b.handled()
	if strings.Contains(thread, "opening words") || !strings.Contains(thread, "answer 0") {
		t.Errorf("the model reads %s", thread)
	}
	for _, call := range b.Slack.Calls("conversations.replies")[before:] {
		if call.Params.Get("limit") == "200" && call.Params.Get("oldest") != asked[0] {
			t.Errorf("the bot reads the thread from %s on, want %s", call.Params.Get("oldest"), asked[0])
		}
	}
}

func TestTheModelSeesWhatTheThreadIsAbout(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-34")
	b := newBench(t)
	alert := b.Slack.Send(fakeslack.Draft{BotID: alerts, BotName: "Alerts", Channel: rig.Channel, Attachments: json.RawMessage(`[{"title":"Checkout is down","text":"5 % of requests fail"}]`)})
	b.Say(rig.Colleague, alert, "again?")
	b.Mention(rig.Requester, alert, "STUB_REPLY it is the queue")
	b.Posted(alert, "it is the queue")
	b.Say(rig.Requester, alert, "since when? STUB_REPLY since noon")
	b.Posted(alert, "since noon")
	thread := b.decisions(1)[0].AllText()
	want := "Thread, oldest first (the last 4 messages before the newest):\n[App] Checkout is down\n  5 % of requests fail\n[Colleague A] again?\n[Writer] @Assistant STUB_REPLY it is the queue\n[Assistant] it is the queue\n\n"
	if !strings.HasPrefix(thread, want) {
		t.Errorf("the model that decides reads\n%s\nwant\n%s", thread, want)
	}
}

func (b *bench) earlierRuns(n int, kind, user, thread string, age time.Duration) {
	b.T.Helper()
	ctx := context.Background()
	_, err := b.DB.Exec(ctx, "insert into conversations (team_id, channel_id, thread_ts) values ($1, $2, $3) on conflict do nothing", fakeslack.TeamID, rig.Channel, thread)
	b.Must(err)
	_, err = b.DB.Exec(ctx, `insert into runs (event_key, kind, conversation_id, team_id, channel_id, thread_ts, user_id, source_ts, request, state, outcome, created_at)
		select gen_random_uuid()::text, $1, c.id, c.team_id, c.channel_id, c.thread_ts, $2, '1.000001', 'x', 'done', 'answer', clock_timestamp() - $3::interval
		from conversations c, generate_series(1, $4) where c.thread_ts = $5`, kind, user, age.String(), n, thread)
	b.Must(err)
}

func (b *bench) judged(n int, age time.Duration) {
	b.T.Helper()
	_, err := b.DB.Exec(context.Background(), `insert into model_requests (at, purpose, team_id, channel_id, thread_ts, user_id, model_key, route, model, effort, outcome, status, duration_ms,
			input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, searches)
		select clock_timestamp() - $1::interval, 'decide', $2, $3, '', '', '', '', '', '', 'completed', 200, 0, 0, 0, 0, 0, 0 from generate_series(1, $4)`, age.String(), fakeslack.TeamID, rig.Channel, n)
	b.Must(err)
}

func TestHowManyMessagesAreJudged(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-27")
	b := newBench(t)
	b.answersNewMessages("")
	b.judged(500, 61*time.Minute)
	b.judged(199, 59*time.Minute)
	b.until(b.Say(rig.Requester, "", "the 200th"), "done")
	b.startsNothing(b.Say(rig.Requester, "", "the 201st"), "one message too many")
	if n := len(b.model.Decisions()); n != 1 {
		t.Errorf("%d decisions", n)
	}
}

func TestHowManyRunsStartFromNewMessages(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-27")
	b := newBench(t)
	b.answersNewMessages("")
	b.trust(alerts)
	b.earlierRuns(100, run.NewMessage, rig.Requester, "1.000001", 61*time.Minute)
	b.earlierRuns(15, run.NewMessage, rig.Requester, "1.000001", 59*time.Minute)
	b.earlierRuns(12, run.Alert, alerts, "1.000001", 59*time.Minute)
	var flood []string
	for range 12 {
		flood = append(flood, b.app(alerts, "", "Checkout is down"))
	}
	b.handled()
	n := 0
	for _, ts := range flood {
		n += len(b.startedBy(ts))
	}
	if n != 3 {
		t.Errorf("%d runs started, want 3 up to the 30th", n)
	}
	decisions := len(b.model.Decisions())
	b.startsNothing(b.Say(rig.Requester, "", "How many orders?"), "one new message too many")
	if len(b.model.Decisions()) != decisions {
		t.Error("a model decided about a message that starts nothing anyway")
	}
	b.Posted(b.Mention(rig.Requester, "", "STUB_REPLY a mention works"), "a mention works")
}

func TestTwoBotsStopTalking(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-28")
	b := newBench(t)
	b.trust(alerts)
	root := b.app(alerts, "", "<@"+fakeslack.BotUser+"> STUB_REPLY 1")
	talk := func(from, to int) {
		t.Helper()
		for i := from; i <= to; i++ {
			text := fmt.Sprintf("STUB_REPLY %d", i)
			if i%2 == 0 {
				text = "<@" + fakeslack.BotUser + "> " + text
			}
			b.until(b.app(alerts, root, text), "done")
		}
	}
	b.until(root, "done")
	talk(2, 10)
	b.earlierRuns(1, run.FollowUp, rig.Requester, root, 0)
	b.startsNothing(b.app(alerts, root, "<@"+fakeslack.BotUser+"> go on"), "the eleventh mention of a bot in a row")
	b.startsNothing(b.app(alerts, root, "go on"), "the eleventh reply of a bot in a row")
	b.until(b.Mention(rig.Requester, root, "STUB_REPLY go on"), "done")
	talk(1, 2)
	b.earlierRuns(100-12, run.BotMention, alerts, "1.000001", 59*time.Minute)
	b.startsNothing(b.app(alerts, "", "<@"+fakeslack.BotUser+"> go on"), "the 101st request of bots")
	b.model.SetScript(func(fakemodel.Request) *fakemodel.Reply {
		return &fakemodel.Reply{Content: fakemodel.Text("CUT").Content, StopReason: "max_tokens"}
	})
	_, err := b.DB.Exec(t.Context(), "update runs set created_at = created_at - interval '61 minutes'")
	b.Must(err)
	again := b.app(alerts, "", "<@"+fakeslack.BotUser+"> fail")
	b.until(again, "done")
	for i := 2; i <= 10; i++ {
		b.app(alerts, again, "<@"+fakeslack.BotUser+"> retry")
		rig.Eventually(t, "the next try", func() bool {
			got := b.startedBy(again)
			return len(got) == i && got[i-1].State == "done"
		})
	}
	b.app(alerts, again, "<@"+fakeslack.BotUser+"> retry")
	b.never("a bot tries again for ever", func() bool { return len(b.startedBy(again)) > 10 })
}

func TestAnOldMessageStartsNothing(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-29")
	b := newBench(t)
	b.answersNewMessages("")
	b.trust(alerts)
	root := b.finished("first")
	b.silentOn("nothing", 3*time.Second)
	old := []string{b.Say(rig.Requester, root, "and refunds?"), b.Say(rig.Requester, "", "How many orders?"), b.app(alerts, "", "Checkout is down")}
	b.decisions(3)
	b.stop()
	b.Clock.Advance(16 * time.Minute)
	b.silentOn("nothing", 0)
	b.start(run.Standard)
	for _, ts := range old {
		b.startsNothing(ts, "an old message")
	}
	if n := len(b.model.Decisions()); n != 3 {
		t.Errorf("%d decisions", n)
	}
}

func TestTheLogNamesEveryVerdict(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-30")
	b := newBench(t)
	b.answersNewMessages("")
	root := b.finished("first")
	b.silentOn("secret remark", 0)
	yes, no := b.Say(rig.Requester, root, "secret question"), b.Say(rig.Requester, "", "secret remark")
	b.until(yes, "done")
	b.startsNothing(no, "a remark")
	b.model.Judge(func(fakemodel.Request) *fakemodel.Reply { return &fakemodel.Reply{Status: 500} })
	failed := b.Say(rig.Requester, "", "secret again")
	b.startsNothing(failed, "a message without a verdict")
	for _, want := range []string{
		fmt.Sprintf(`msg="automatic reply accepted" reason=decider channel=%s message_ts=%s thread_ts=%s`, rig.Channel, yes, root),
		fmt.Sprintf(`msg="automatic reply skipped" reason=decider channel=%s message_ts=%s thread_ts=%s`, rig.Channel, no, no),
		fmt.Sprintf(`msg="automatic reply skipped" reason=decider_unavailable channel=%s message_ts=%s thread_ts=%s`, rig.Channel, failed, failed),
	} {
		if strings.Count(b.Logged(), want) != 1 {
			t.Errorf("the log does not say once: %s", want)
		}
	}
	if strings.Contains(b.Logged(), "secret") {
		t.Error("the log holds what was said")
	}
}

func TestTheModelThatDecides(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "REP-31")
	b := newBench(t)
	b.model.Judge(func(fakemodel.Request) *fakemodel.Reply { return fakemodel.Verdict(false) })
	root := b.finished("first")
	b.Say(rig.Requester, root, "thanks")
	if got := b.decisions(1)[0].Model; got != "o" {
		t.Errorf("%s decides", got)
	}
	rig.Eventually(t, "the record of the decision", func() bool {
		return b.Count("select count(*) from model_requests where purpose = 'decide' and model_key = 'opus' and effort = 'low'") == 1
	})
}
