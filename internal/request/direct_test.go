package request_test

import (
	"context"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/access"
	"lumi/internal/run"
	"lumi/internal/spec"
)

const chat = "D0E2EP0001"

func (b *bench) askDirectly(own rig.Chat, thread, text string) (string, shown) {
	b.T.Helper()
	s := own.Ask(thread, text)
	return s.Thread, b.accepted(s, text)
}

func (b *bench) accepted(s access.Subject, text string) shown {
	b.T.Helper()
	return b.served(s.Source, func(tx pgx.Tx) (conversation string, err error) {
		conversation, _, err = run.Accept(context.Background(), tx, run.Start{Subject: s, EventKey: s.Source, Text: text})
		return conversation, err
	})
}

func TestWhatTheModelReadsInADirectMessage(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTX-20", "DIR-10", "DIR-15")
	b := newBench(t)
	b.DirectOn()
	own := b.Chat(chat, rig.Requester)
	_, err := b.DB.Exec(t.Context(), "insert into channel_notes (team_id, channel_id, id, text, created_by, confirmed_by, thread_ts, source_ts, confirmed_at) values ($1, 'direct', 1, 'a note of somebody', $2, $2, '1.0', '1.0', now())", fakeslack.TeamID, rig.Requester)
	b.Must(err)
	root := own.Say("", "Look into the queue.")
	own.Say(root, "!memory remember the password")
	own.Say(root, "help")
	own.Say(root, "It is the one in staging.")
	_, seen := b.askDirectly(own, root, "who is on call?")
	text := seen.text()
	if !strings.HasPrefix(text, "This is a direct message with the requester; nobody else reads it. Requester: ") {
		t.Errorf("the request begins with %.200q", text)
	}
	contains(t, text, "Look into the queue.")
	contains(t, text, "It is the one in staging.")
	for _, not := range []string{"!memory", "the password", "Slack channel", "topic", "These are the settings now.", "Direct messages", chat} {
		if strings.Contains(text, not) {
			t.Errorf("the request holds %q: %s", not, text)
		}
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	last := b.requests[len(b.requests)-1]
	for _, part := range last.System {
		if strings.Contains(part, "a note of somebody") {
			t.Errorf("a note reaches the request: %s", part)
		}
	}
}
