package bot_test

import (
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"

	"lumi/e2e/fakemodel"
	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/access"
	"lumi/internal/run"
	"lumi/internal/spec"
)

func (b *bench) requestCount(want int) {
	b.T.Helper()
	b.requests(want)
	b.never("another model request", func() bool { return len(b.model.Requests()) != want })
}

func TestAMutedThreadIsSilent(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CMD-28", "CMD-30", "CMD-7")
	b := newBench(t)
	root := b.Mention(rig.Requester, "", "STUB_REPLY one")
	b.Posted(root, "one")
	b.Say(rig.Requester, root, "STUB_REPLY followed")
	b.Posted(root, "followed")
	mute := func() {
		t.Helper()
		before := len(b.Own(root))
		b.command(rig.Colleague, root, "!mute")
		if post := b.own(root, before+1)[before]; post.Text != ":mute: Muted in this thread by <@"+rig.Colleague+">. I reply again when someone mentions me here with a new request or sends `!unmute`. Scheduled follow-ups here are skipped while muted; `stop` cancels them." {
			t.Fatal(post.Text)
		}
	}
	mute()
	b.stop()
	b.start(run.Standard)
	b.Say(rig.Requester, root, "STUB_REPLY never")
	b.requestCount(2)
	started := true
	subject := access.Subject{Team: fakeslack.TeamID, Channel: rig.Channel, Thread: root, User: rig.Requester, Source: root}
	b.Must(b.DB.Tx(t.Context(), func(tx pgx.Tx) (err error) {
		_, started, err = run.Accept(t.Context(), tx, run.Start{Subject: subject, EventKey: "by itself", Kind: run.Reply, Text: "x"})
		return err
	}))
	if started {
		t.Fatal("a run started by itself in a muted thread")
	}
	b.command(rig.Requester, root, "!unmute")
	b.Posted(root, ":loud_sound: Unmuted in this thread by <@"+rig.Requester+">.")
	b.Say(rig.Requester, root, "STUB_REPLY after unmute")
	b.Posted(root, "after unmute")
	mute()
	b.Mention(rig.Requester, root, "STUB_REPLY by mention")
	b.Posted(root, "by mention")
	b.Say(rig.Requester, root, "STUB_REPLY back again")
	b.Posted(root, "back again")
	b.model.SetScript(func(fakemodel.Request) *fakemodel.Reply {
		return &fakemodel.Reply{Content: []fakemodel.Block{{Type: "text", Text: "CUT"}}, StopReason: "max_tokens"}
	})
	cut := b.Mention(rig.Requester, root, "too long")
	b.Posted(root, "Press Try again")
	b.until(cut, "done")
	b.model.SetScript(nil)
	mute()
	b.Mention(rig.Requester, root, "retry")
	b.handled()
	if n := b.Count("select count(*) from conversations where muted"); n != 0 {
		t.Fatal("still muted after a retry by mention")
	}
}

func TestControlsWorkInAMutedThread(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CMD-29")
	b := newBench(t)
	b.model.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
		switch len(b.model.Requests()) {
		case 1:
			return fakemodel.Tool("ask_user", map[string]any{"question": "Which environment?"})
		case 2:
			return fakemodel.Text("RESULT")
		}
		return nil
	})
	muted := func() bool { return b.Count("select count(*) from conversations where muted") == 1 }
	root := b.Mention(rig.Requester, "", "deploy?")
	b.Posted(root, "Which environment?")
	b.until(root, "waiting")
	b.command(rig.Requester, root, "!mute")
	b.Say(rig.Requester, root, "staging")
	b.handled()
	if b.state(root) != "waiting" || !muted() {
		t.Fatal("a message without a mention answered a question in a muted thread")
	}
	b.Say(rig.Requester, root, "continue staging")
	b.Posted(root, "RESULT")
	b.until(root, "done")
	if !muted() {
		t.Fatal("an answer ended the silence")
	}
	b.until(root, "done")
	b.Say(rig.Requester, root, "status")
	b.Told(rig.Requester, "I’m not working in this thread right now.")
	b.command(rig.Requester, root, "!unmute")
	working := b.Mention(rig.Requester, root, held)
	b.until(working, "working")
	b.command(rig.Requester, root, "!mute")
	b.Say(rig.Requester, root, "and one thing more")
	b.handled()
	if n := b.Count("select count(*) from corrections"); n != 0 {
		t.Fatal("a message without a mention corrected a request in a muted thread")
	}
	b.Say(rig.Requester, root, "stop")
	b.Posted(root, "Stopped by <@"+rig.Requester+">.")
	if !muted() {
		t.Fatal("`stop` ended the silence")
	}
}

func TestRestartBeginsANewConversation(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CMD-31", "CMD-7")
	b := newBench(t)
	root := b.Mention(rig.Requester, "", "STUB_REPLY amber-582")
	b.Posted(root, "amber-582")
	_, err := b.DB.Exec(t.Context(), "update conversations set private = true")
	b.Must(err)
	b.model.SetScript(func(fakemodel.Request) *fakemodel.Reply {
		return &fakemodel.Reply{Content: []fakemodel.Block{{Type: "text", Text: "CUT"}}, StopReason: "max_tokens"}
	})
	failed := b.Mention(rig.Requester, root, "the long one")
	b.Posted(root, "Press Try again")
	b.until(failed, "done")
	b.model.SetScript(nil)
	b.command(rig.Requester, root, "!mute")
	before := len(b.Own(root))
	b.command(rig.Colleague, root, "!restart")
	if post := b.own(root, before+1)[before]; post.Text != ":arrows_counterclockwise: Restarted by <@"+rig.Colleague+">. My next reply starts a fresh conversation and rereads this thread." {
		t.Fatal(post.Text)
	}
	if n := b.Count("select count(*) from conversations where private and muted"); n != 1 {
		t.Fatal("a restart changed the silence or the limits after private data")
	}
	b.stop()
	b.start(run.Standard)
	asked := len(b.model.Requests())
	b.Mention(rig.Requester, root, "retry")
	last := b.requests(asked + 1)[asked]
	if text := last.Blocks(0)[0].Text; len(last.Messages) != 1 || !strings.Contains(text, "the long one") || !strings.Contains(text, "Below are the thread's earlier messages") || !strings.Contains(text, "amber-582") {
		t.Fatalf("%d messages:\n%s", len(last.Messages), text)
	}
	rig.Eventually(t, "the end of the retry", func() bool { return b.Count("select count(*) from runs where state <> 'done'") == 0 })
	b.Mention(rig.Requester, root, "STUB_REPLY next")
	b.Posted(root, "next")
	if n := len(b.requests(asked + 2)[asked+1].Messages); n != 3 {
		t.Fatalf("the request after the restart does not go on with the new conversation: %d messages", n)
	}
}

func TestRestartWaitsForTheEnd(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CMD-32")
	b := newBench(t)
	epoch := func() int { return b.Count("select sum(epoch) from conversations") }
	root := b.Mention(rig.Requester, "", held)
	b.requests(1)
	const busy = "I’m still working or waiting for an answer in this thread."
	b.command(rig.Requester, root, "!restart")
	b.Told(rig.Requester, busy)
	b.model.SetScript(ask())
	asking := b.Mention(rig.Colleague, "", "deploy?")
	b.Posted(asking, "Which environment?")
	b.until(asking, "waiting")
	b.command(rig.Colleague, asking, "!restart")
	b.Told(rig.Colleague, busy)
	if epoch() != 2 {
		t.Fatal("restarted while the bot works or waits")
	}
	b.Say(rig.Colleague, asking, "stop")
	b.Posted(asking, "Stopped by")
	b.until(asking, "done")
	b.command(rig.Colleague, asking, "!restart")
	b.Posted(asking, "Restarted by")
	if epoch() != 3 {
		t.Fatal("not restarted")
	}
}

func TestThreadCommandsNeedTheirThread(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CMD-33")
	b := newBench(t)
	root := b.Mention(rig.Requester, "", "STUB_REPLY one")
	b.Posted(root, "one")
	strange := b.Say(rig.Colleague, "", "nothing for the bot")
	for _, c := range []struct{ thread, line, want string }{
		{"", "!mute", "Muting works per thread: send `<@" + fakeslack.BotUser + "> !mute` inside the thread you mean."},
		{"", "!unmute", "Unmuting works per thread"},
		{"", "!restart", "Restarting works per thread"},
		{strange, "!mute", "I’m not active in this thread."},
		{strange, "!restart", "I’m not active in this thread."},
		{root, "!unmute", "Not muted."},
	} {
		before := len(b.Slack.Ephemerals(rig.Requester))
		ts := b.Mention(rig.Requester, c.thread, c.line)
		rig.Eventually(t, "a note for "+c.line, func() bool { return len(b.Slack.Ephemerals(rig.Requester)) > before })
		if note := b.Slack.Ephemerals(rig.Requester)[before]; !strings.Contains(note.Text, c.want) || len(b.Own(ts)) != 0 {
			t.Fatalf("%s: %s", c.line, note.Text)
		}
	}
	b.command(rig.Requester, root, "!mute")
	b.command(rig.Requester, root, "!mute")
	b.Told(rig.Requester, "Already muted.")
	b.own(root, 2)
	b.own(strange, 0)
	if n := b.Count("select count(*) from conversations"); n != 1 {
		t.Fatalf("%d threads are known", n)
	}
}
