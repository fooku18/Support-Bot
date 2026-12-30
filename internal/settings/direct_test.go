package settings_test

import (
	"errors"
	"os"
	"strings"
	"testing"

	"lumi/internal/db"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

func (b bench) direct() string {
	b.Helper()
	c, err := b.Channel(b.Context(), team, settings.DirectID)
	b.must(err)
	used, err := b.Assigned(b.Context(), team, settings.DirectID)
	b.must(err)
	var tools []string
	for _, one := range used {
		tools = append(tools, one.Label)
	}
	return strings.TrimSpace(c.Name + " " + map[bool]string{true: "on", false: "off"}[c.Enabled] + " " + c.Instructions + " " + strings.Join(tools, " "))
}

func TestDirectMessagesStartOff(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DIR-17")
	b := newBench(t)
	server := b.server("handbook")
	b.must(b.GiveToNewChannels(t.Context(), admin, team, server.ID, true))
	b.equal("a new workspace", b.direct(), "Direct messages off")
	b.must(b.TurnOnDirect(t.Context(), admin, team))
	b.equal("turned on", b.direct(), "Direct messages on")
	if c := b.lastChange(); c.Action != "channel.enable" || !strings.Contains(c.Target, settings.DirectID) {
		t.Errorf("recorded %+v", c)
	}
	was, err := b.Choices(t.Context(), team, settings.DirectID)
	b.must(err)
	_, err = b.SaveChoices(t.Context(), admin, team, settings.DirectID, was.Fingerprint(), func(c *settings.Choices) { c.Instructions = "Be short." })
	b.must(err)
	b.must(b.Pair(t.Context(), admin, paired, "second-token"))
	b.equal("paired again", b.direct(), "Direct messages on Be short.")

	_, err = b.db.Exec(t.Context(), "delete from channels where channel_id = 'direct'")
	b.must(err)
	update, err := os.ReadFile("../db/migrations/0008_direct_messages.sql")
	b.must(err)
	for range 2 {
		_, err = b.db.Exec(t.Context(), string(update))
		b.must(err)
		b.equal("after an update", b.direct(), "Direct messages off")
	}
}

func TestDirectMessagesShareALimit(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DIR-19")
	b := newBench(t)
	c := b.server("handbook")
	b.listed(c, found("query", settings.Unmarked, "1"))
	most := 2
	b.must(b.SetLimit(t.Context(), admin, team, c.ID, settings.DirectID, "query", &most))
	b.count(c, "D0123456781", "query")
	b.count(c, "D0123456782", "query")
	for _, chat := range []string{"D0123456781", "D0123456783"} {
		if _, reached := b.count(c, chat, "query"); reached == nil || !strings.HasPrefix(reached.Error(), "The daily limit for direct messages of 2 calls") {
			t.Errorf("%s: %v", chat, reached)
		}
	}
	if _, reached := b.count(c, channel, "query"); reached != nil {
		t.Errorf("a channel: %v", reached)
	}
	var stored int
	b.must(b.db.QueryRow(t.Context(), "select count(*) from mcp_calls where channel_id like 'D%'").Scan(&stored))
	if stored != 0 {
		t.Errorf("%d counts hold the ID of a single chat", stored)
	}
	most = 0
	b.must(b.SetLimit(t.Context(), admin, team, c.ID, settings.DirectID, "query", &most))
	if _, reached := b.count(c, "D0123456783", "query"); reached == nil || !strings.Contains(reached.Error(), "direct messages") {
		t.Errorf("blocked: %v", reached)
	}
}

func TestDirectMessagesAreNoChannel(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "DIR-22", "DIR-24", "DIR-25", "DIR-26")
	b := newBench(t)
	b.turnOn(channel)
	b.must(b.TurnOnDirect(t.Context(), admin, team))
	list, err := b.Channels(t.Context(), team)
	b.must(err)
	overviews, err := b.ChannelOverviews(t.Context(), team)
	b.must(err)
	named, err := b.ChannelsWithID(t.Context(), settings.DirectID)
	b.must(err)
	if len(list) != 1 || len(overviews) != 1 || len(named) != 0 {
		t.Errorf("%d channels, %d overviews, %d with the ID", len(list), len(overviews), len(named))
	}
	if err := b.ResetChannel(t.Context(), admin, team, settings.DirectID); !errors.Is(err, db.ErrNotFound) {
		t.Errorf("a reset says %v", err)
	}
	b.equal("after the reset", b.direct(), "Direct messages on")
	_, err = b.AddSkill(t.Context(), admin, team, settings.DirectID, settings.SkillDraft{Slug: "own", Description: "How to.", Instructions: "Look.", Enabled: true})
	if !errors.Is(err, db.ErrNotFound) {
		t.Errorf("a skill of its own says %v", err)
	}
	label := "Forge"
	made, err := b.SaveConnection(t.Context(), admin, team, "", plain, settings.Edit{Label: &label})
	b.must(err)
	_, err = b.Assign(t.Context(), admin, team, settings.DirectID, map[string]string{plain.Name: made.ID})
	b.must(err)
	b.refused(b.DeleteConnection(t.Context(), admin, team, made.ID), "Direct messages still use this connection.")
}
