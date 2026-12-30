package bot_test

import (
	"context"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/run"
	"lumi/internal/schema"
	"lumi/internal/settings"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

const (
	ownChat     = "D0E2EP0001"
	otherChat   = "D0E2EP0002"
	notThere    = "I can’t answer direct messages from you at the moment. Mention me in a channel instead."
	notInDirect = "This command doesn’t work in direct messages. Use it in a channel."
	whoReads    = "Only you and I see this chat. The people who run me can look up your questions and my answers until they are deleted, 90 days after the last question in a thread. If an answer could help others, ask in a channel."
	directSpent = "Direct messages have used their monthly budget. I can start new work again next month (UTC) or when an admin raises the budget."
)

func (b *bench) chats() (own, other rig.Chat) {
	b.DirectOn()
	return b.Chat(ownChat, rig.Requester), b.Chat(otherChat, rig.Colleague)
}

func (b *bench) toldTimes(user, notice string) (n int) {
	for _, e := range b.Slack.Ephemerals(user) {
		if e.Text == notice {
			n++
		}
	}
	return n
}

func TestADirectMessageIsARequest(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DIR-1", "DIR-2")
	b := newBench(t)
	own, other := b.chats()
	root := own.Say("", "STUB_REPLY my first secret")
	own.Posted(root, "my first secret")
	own.Say(root, "STUB_REPLY and the second")
	own.Posted(root, "and the second")
	mentioned := own.Say("", "<@"+fakeslack.BotUser+"> STUB_REPLY with a mention")
	own.Posted(mentioned, "with a mention")
	theirs := other.Say("", "STUB_REPLY theirs")
	other.Posted(theirs, "theirs")
	sent := own.Slack.Send(fakeslack.Draft{User: rig.Requester, Channel: ownChat, Text: "STUB_REPLY a file", Files: []fakeslack.File{{Name: "notes.txt", MIME: "text/plain", Data: []byte("in the file")}}})
	own.Posted(sent, "a file")
	b.never("a message was answered twice", func() bool {
		return b.runs() != 5 || len(own.Own(root)) != 2 || len(own.Own(mentioned)) != 1 || len(other.Own(theirs)) != 1
	})
	if n := len(b.model.Decisions()); n != 0 {
		t.Errorf("a model decided %d times whether a message is meant for the bot", n)
	}
	seen := b.model.Requests()
	if text := seen[1].AllText(); len(seen[1].Messages) < 3 || !strings.Contains(text, "my first secret") || !strings.Contains(text, "and the second") {
		t.Errorf("the follow-up does not go on with the conversation: %s", text)
	}
	for _, i := range []int{2, 3} {
		if strings.Contains(seen[i].AllText(), "secret") {
			t.Errorf("request %d holds what another conversation said: %s", i, seen[i].AllText())
		}
	}
	if !strings.Contains(seen[4].AllText(), "in the file") {
		t.Errorf("the file is missing: %s", seen[4].AllText())
	}
}

func TestWhoGetsNoAnswerToADirectMessage(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DIR-3", "DIR-5")
	b := newBench(t)
	own, other := b.Chat(ownChat, rig.Requester), b.Chat(otherChat, rig.Colleague)
	own.Say("", "Are you there?")
	b.Told(rig.Requester, notThere)
	b.DirectOn()
	b.Slack.AddUser(fakeslack.User{ID: rig.Colleague, Name: "colleague", Guest: true})
	other.Say("", "And for me?")
	b.Told(rig.Colleague, notThere)
	const third = "D0E2EP0003"
	b.Slack.AddChannel(fakeslack.Channel{ID: third, Direct: true, Members: []string{rig.Colleague, fakeslack.BotUser}})
	b.Slack.Send(fakeslack.Draft{User: rig.Outsider, Channel: third, Text: "Whose chat is this?"})
	b.never("somebody was told twice, or got an answer", func() bool {
		return b.toldTimes(rig.Requester, notThere) != 1 || b.toldTimes(rig.Colleague, notThere) != 1 || b.runs() != 0
	})
	if n := len(b.Slack.Ephemerals(rig.Outsider)); n != 0 || len(b.model.Requests())+len(b.model.Decisions()) != 0 {
		t.Errorf("%d notices in the chat of somebody else, %d requests", n, len(b.model.Requests()))
	}
}

func TestARefusalThatSlackDoesNotTakeIsNotRepeated(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DIR-3")
	b := newBench(t)
	own := b.Chat(ownChat, rig.Requester)
	b.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method == "chat.postEphemeral" {
			return &fakeslack.Fault{Status: 503}
		}
		return nil
	})
	own.Say("", "Are you there?")
	tried := func() int { return len(b.Slack.Calls("chat.postEphemeral")) }
	rig.Eventually(t, "the refusal", func() bool { return tried() > 0 })
	b.handled()
	b.Slack.SetFault(nil)
	b.never("the refusal was tried again", func() bool { return len(b.Slack.Ephemerals(rig.Requester)) != 0 })
	if left := b.Count("select count(*) from slack_events where handled_at is null"); left != 0 {
		t.Errorf("%d notices wait", left)
	}
}

func TestTurningDirectMessagesOffEndsARequest(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DIR-4")
	b := newBench(t)
	own, _ := b.chats()
	resume := b.model.Pause()
	root := own.Say("", "STUB_REPLY too late")
	b.requests(1)
	b.Must(b.Settings.TurnOff(t.Context(), rig.Actor, fakeslack.TeamID, settings.DirectID))
	resume()
	b.until(root, "done")
	b.never("an answer was posted", func() bool { return len(own.Own(root)) != 0 })
}

func TestAClickInTheChatOfSomebodyElse(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DIR-5")
	b := newBench(t)
	own, _ := b.chats()
	root := own.Say("", "STUB_REPLY mine")
	answer := own.Posted(root, "mine")
	b.Press(rig.Colleague, answer, "Helpful")
	b.never("the click had an effect", func() bool { return b.votes() != "" || len(b.Slack.Ephemerals(rig.Colleague)) != 0 })
}

func TestWhatStartsNothingInADirectMessage(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DIR-6")
	b := newBench(t)
	own, _ := b.chats()
	b.Slack.Send(fakeslack.Draft{BotID: "B0E2EOTHER", BotName: "another app", Channel: ownChat, Text: "STUB_REPLY from an app"})
	const group = "G0E2EC0009"
	b.Slack.AddChannel(fakeslack.Channel{ID: group, Name: "mpdm-requester--colleague--lumi-1", Private: true, Members: []string{fakeslack.BotUser, rig.Requester, rig.Colleague}, Flags: map[string]any{"is_mpim": true}})
	b.Slack.Send(fakeslack.Draft{User: rig.Requester, Channel: group, Text: "STUB_REPLY in a group"})
	b.never("something started a run", func() bool { return b.runs() != 0 })
	root := own.Say("", "STUB_REPLY once")
	own.Posted(root, "once")
	b.until(root, "done")
	b.Slack.Edit(ownChat, root, "STUB_REPLY twice")
	b.never("an edit started a run", func() bool { return b.runs() != 1 })
	resume := b.model.Pause()
	gone := own.Say("", "STUB_REPLY for a deleted message")
	b.requests(2)
	b.Slack.Delete(ownChat, gone)
	b.until(gone, "done")
	resume()
	b.never("a deleted request was answered", func() bool { return len(own.Own(gone)) != 0 })
}

func TestControlsInADirectMessage(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DIR-7")
	b := newBench(t)
	own, _ := b.chats()
	resume := b.model.Pause()
	root := own.Say("", "STUB_REPLY about staging")
	b.requests(1)
	own.Say(root, "STUB_REPLY I meant production")
	rig.Eventually(t, "the correction", func() bool { return b.Count("select count(*) from corrections") == 1 })
	resume()
	own.Posted(root, "I meant production")
	b.until(root, "done")
	if n := b.runs(); n != 1 {
		t.Errorf("a correction made %d runs", n)
	}
	failed := own.Say("", "STUB_LENGTH")
	b.until(failed, "done")
	before := len(b.model.Requests())
	own.Say(failed, "retry")
	b.requests(before + 1)
	rig.Eventually(t, "the second try", func() bool {
		return b.Count("select count(*) from runs where thread_ts = $1 and state = 'done'", failed) == 2
	})
	for _, word := range []string{"stop", "cancel"} {
		held := own.Say("", "STUB_HOLD 60")
		b.until(held, "working")
		own.Say(held, word)
		b.until(held, "done")
	}
}

func TestVotesAndAnotherAnswerInADirectMessage(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DIR-7", "DIR-13")
	noop := func(context.Context, tool.Request, struct{}) (tool.Result, error) {
		return tool.Result{Text: "done"}, nil
	}
	b := newBench(t, tool.New(tool.Spec{Name: "write_there", Description: "Write there.", Writes: true, Input: schema.Object()}, noop), tool.New(tool.Spec{Name: "change_there", Description: "Change there.", Changes: true, Input: schema.Object()}, noop), tool.New(tool.Spec{Name: "read_there", Description: "Read there.", Input: schema.Object()}, noop))
	own, _ := b.chats()
	b.Must(rig.Choose(t.Context(), b.Settings, settings.DirectID, func(c *settings.Choices) { c.Effort = "medium" }))
	root := own.Say("", "STUB_REPLY an answer")
	answer := own.Posted(root, "an answer")
	b.Press(rig.Requester, answer, "Helpful")
	b.Told(rig.Requester, "Thanks, your vote was saved: Helpful.")
	b.unhelpful(rig.Requester, answer)
	offer := b.because(rig.Requester, "wrong", "")
	label := rig.Labels(offer.Buttons())
	if !strings.Contains(label, "Think harder") {
		t.Fatalf("the buttons are %s: %s", label, offer.Text)
	}
	i := slices.IndexFunc(offer.Buttons(), func(one fakeslack.Button) bool { return one.Text == "Think harder" })
	b.Slack.Click(rig.Requester, ownChat, offer.TS, offer.Buttons()[i])
	rig.Eventually(t, "the second answer", func() bool { return len(own.Own(root)) == 2 })
	if got := b.votes(); !strings.HasPrefix(got, rig.Requester+":down:") {
		t.Errorf("the votes are %q", got)
	}
	thread := b.Mention(rig.Requester, "", "STUB_REPLY in a channel")
	b.Posted(thread, "in a channel")
	seen := b.model.Requests()
	for i, asked := range seen {
		if last := i == len(seen)-1; !asked.HasTool("read_there") || asked.HasTool("write_there") != last || asked.HasTool("change_there") != last {
			t.Errorf("request %d of %d has the tool that writes: %v, the one that changes: %v", i, len(seen), asked.HasTool("write_there"), asked.HasTool("change_there"))
		}
	}
}

func TestAReplyAnswersAQuestionInADirectMessage(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DIR-8")
	b := newBench(t)
	own, _ := b.chats()
	b.model.SetScript(ask("staging", "production"))
	root := own.Say("", "deploy?")
	own.Posted(root, "Which environment?")
	b.until(root, "waiting")
	for i, text := range []string{"", "staging"} {
		b.Slack.Send(fakeslack.Draft{User: rig.Requester, Channel: ownChat, Thread: root, Text: text, Files: []fakeslack.File{{Name: "notes.txt", MIME: "text/plain", Data: []byte("x")}}})
		rig.Eventually(t, "the word that a question waits", func() bool { return b.toldTimes(rig.Requester, run.OpenQuestion) == i+1 })
	}
	b.never("a file answered the question", func() bool {
		return b.Count("select count(*) from runs where state = 'waiting'") != 1 || len(b.model.Requests()) != 1
	})
	own.Say(root, "the one in Berlin")
	own.Posted(root, "RESULT", "User answered: the one in Berlin")
	b.never("the answer became a request", func() bool { return b.runs() != 1 })
}

func TestTheFirstAnswerSaysWhoReadsIt(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DIR-9")
	b := newBench(t)
	own, other := b.chats()
	says := func(m fakeslack.Message) bool { return strings.Contains(string(m.Blocks), whoReads) }
	root := own.Say("", "STUB_REPLY one")
	if !says(own.Posted(root, "one")) {
		t.Error("the first answer does not say who reads it")
	}
	own.Say(root, "STUB_REPLY two")
	if says(own.Posted(root, "two")) {
		t.Error("the second answer says it again")
	}
	next := own.Say("", "STUB_REPLY three")
	if says(own.Posted(next, "three")) {
		t.Error("the answer in another thread says it again")
	}
	theirs := other.Say("", "STUB_REPLY four")
	if !says(other.Posted(theirs, "four")) {
		t.Error("the first answer to a colleague does not say it")
	}
	thread := b.Mention(rig.Requester, "", "STUB_REPLY five")
	if says(b.Posted(thread, "five")) {
		t.Error("an answer in a channel says it")
	}
}

func TestCommandsInADirectMessage(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DIR-10", "DIR-11")
	b := newBench(t)
	own, _ := b.chats()
	root := own.Say("", "STUB_REPLY remember 7391")
	own.Posted(root, "remember 7391")
	b.until(root, "done")
	for i, line := range []string{"!memory remember the secret", "!config", "!feedback it is slow", "!mute", "!unmute", "!fork look into it", "<@" + fakeslack.BotUser + "> !memory", "!nothing"} {
		own.Say(root, line)
		rig.Eventually(t, "the refusal of "+line, func() bool { return b.toldTimes(rig.Requester, notInDirect) == i+1 })
	}
	if n := b.Count("select count(*) from channel_notes") + b.Count("select count(*) from feedback_reports") + b.Count("select count(*) from conversations where muted"); n != 0 || b.runs() != 1 {
		t.Errorf("%d changes, %d runs", n, b.runs())
	}
	own.Say(root, "!restart")
	own.Posted(root, "fresh conversation")
	own.Say(root, "STUB_REPLY after it")
	own.Posted(root, "after it")
	seen := b.model.Requests()
	if text := seen[len(seen)-1].AllText(); len(seen[len(seen)-1].Messages) != 1 || strings.Contains(text, "the secret") || !strings.Contains(text, "7391") {
		t.Errorf("the request after a restart: %s", text)
	}
	for i, line := range []string{"!help", "help", "<@" + fakeslack.BotUser + "> !help"} {
		ts := own.Say("", line)
		if post := own.Posted(ts, "What I can do in direct messages"); post.Text == "" {
			t.Errorf("help %d is empty", i)
		}
	}
	own.Say("", "!restart")
	b.Told(rig.Requester, "restart")
}

func TestHelpInADirectMessage(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DIR-12", "DIR-16")
	b := newBench(t)
	own, _ := b.chats()
	b.server("Not here", true)
	gitlab, err := rig.Connect(t.Context(), b.Settings, b.kind("gitlab"), "GitLab", nil, nil)
	b.Must(err)
	_, err = b.Settings.Assign(t.Context(), rig.Actor, fakeslack.TeamID, settings.DirectID, map[string]string{"gitlab": gitlab.ID})
	b.Must(err)
	post := own.Posted(own.Say("", "!help"), "What I can do")
	got := strings.Join(parts(t, post), "\n")
	for _, want := range []string{"without a mention", "*Tools here*\nGitLab", "Why did this pipeline fail?", "`!help`", "`!restart`"} {
		if !strings.Contains(got, want) {
			t.Errorf("it does not say %q: %s", want, got)
		}
	}
	for _, not := range []string{"https://", "Not here", "off here", "!memory", "!config"} {
		if strings.Contains(got, not) {
			t.Errorf("it says %q: %s", not, got)
		}
	}
}

func TestDirectMessagesShareOneBudget(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DIR-18")
	b := newBench(t)
	own, other := b.chats()
	root := own.Say("", "STUB_REPLY one")
	own.Posted(root, "one")
	b.until(root, "done")
	rig.Eventually(t, "the usage", func() bool { return b.Count("select count(*) from model_requests") > 0 })
	if n := b.Count("select count(*) from model_requests where channel_id <> 'direct'"); n != 0 {
		t.Errorf("%d usage records hold the ID of a single chat", n)
	}
	b.budget(settings.DirectID, "0.01")
	_, err := b.DB.Exec(t.Context(), "update model_requests set usd = 0.02")
	b.Must(err)
	for _, one := range []rig.Chat{other, own} {
		ts := one.Say("", "STUB_REPLY more")
		if post := one.Posted(ts, directSpent); post.Text != directSpent {
			t.Errorf("the refusal says %q", post.Text)
		}
	}
	thread := b.Mention(rig.Requester, "", "STUB_REPLY in a channel")
	b.Posted(thread, "in a channel")
	b.never("a refused message started a run", func() bool { return b.runs() != 2 })
}

func TestADirectMessageThatCannotBeHandledIsAnswered(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DIR-29")
	b := newBench(t)
	own, _ := b.chats()
	b.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method == "users.info" {
			return &fakeslack.Fault{Error: "internal_error"}
		}
		return nil
	})
	own.Say("", "!help")
	rig.Eventually(t, "the notice", func() bool {
		_, err := b.DB.Exec(t.Context(), "update slack_events set attempts = greatest(attempts, 4) where handled_at is null")
		b.Must(err)
		return b.toldTimes(rig.Requester, "I can’t take this request right now.") == 1
	})
	if n := b.runs(); n != 0 {
		t.Errorf("%d runs", n)
	}
}

func (b *bench) old() {
	b.T.Helper()
	for _, table := range []string{"runs", "conversations"} {
		_, err := b.DB.Exec(b.T.Context(), "update "+table+" set created_at = now() - interval '91 days'")
		b.Must(err)
	}
}

func TestADeletedConversationReadsTheThreadAgain(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DIR-30")
	b := newBench(t)
	own, _ := b.chats()
	root := own.Say("", "STUB_REPLY about the queue")
	own.Posted(root, "about the queue")
	b.until(root, "done")
	conversation := func() (id string) {
		t.Helper()
		b.Must(b.DB.QueryRow(t.Context(), "select id::text from conversations where thread_ts = $1", root).Scan(&id))
		return id
	}
	before := conversation()
	b.old()
	b.Must(run.Forget(t.Context(), b.DB, time.Now()))
	own.Say(root, "STUB_REPLY and later")
	own.Posted(root, "and later")
	if conversation() == before {
		t.Error("the old conversation goes on")
	}
	seen := b.model.Requests()
	last := seen[len(seen)-1]
	if text := last.AllText(); len(last.Messages) != 1 || !strings.Contains(text, "The request was made in a Slack thread.") || !strings.Contains(text, `STUB_REPLY about the queue`) {
		t.Errorf("the later request has %d messages: %s", len(last.Messages), text)
	}
}

func TestAClickWhileTheConversationIsDeleted(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DIR-30")
	b := newBench(t)
	own, _ := b.chats()
	root := own.Say("", "STUB_REPLY an answer")
	answer := own.Posted(root, "an answer")
	b.until(root, "done")
	b.unhelpful(rig.Requester, answer)
	offer := b.because(rig.Requester, "wrong", "")
	b.Must(b.DB.Tx(t.Context(), func(tx pgx.Tx) error {
		if _, err := tx.Exec(t.Context(), "delete from conversations where thread_ts = $1", root); err != nil {
			return err
		}
		b.Slack.Click(rig.Requester, ownChat, offer.TS, offer.Buttons()[0])
		rig.Eventually(t, "the click to wait", func() bool {
			return b.Count("select count(*) from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query like '%from conversations%'") > 0
		})
		return nil
	}))
	b.Told(rig.Requester, "This answer can’t be answered again any more.")
	b.handled()
	if b.Errors() != "" {
		t.Errorf("the log has %s", b.Errors())
	}
}
