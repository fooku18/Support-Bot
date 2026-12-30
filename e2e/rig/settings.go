package rig

import (
	"context"
	"fmt"
	"slices"

	"lumi/e2e/fakeslack"
	"lumi/internal/settings"
)

const Actor = "test"

func Pair(ctx context.Context, s *settings.Store) error {
	return s.Pair(ctx, Actor, settings.Workspace{TeamID: fakeslack.TeamID, Name: "E2E", BotUserID: fakeslack.BotUser, BotID: fakeslack.BotID}, fakeslack.BotToken)
}

func TurnOn(ctx context.Context, s *settings.Store, channel, name string) error {
	return s.TurnOn(ctx, Actor, settings.Place{TeamID: fakeslack.TeamID, ChannelID: channel, Name: name})
}

func Choose(ctx context.Context, s *settings.Store, channel string, edit func(*settings.Choices)) error {
	was, err := s.Choices(ctx, fakeslack.TeamID, channel)
	if err != nil {
		return err
	}
	_, err = s.SaveChoices(ctx, Actor, fakeslack.TeamID, channel, was.Fingerprint(), edit)
	return err
}

func Connect(ctx context.Context, s *settings.Store, kind settings.Kind, label string, given map[string]any, credential settings.Credential) (settings.Connection, error) {
	return s.SaveConnection(ctx, Actor, fakeslack.TeamID, "", kind, settings.Edit{Label: &label, Settings: given, Credential: credential})
}

func GiveServers(ctx context.Context, s *settings.Store, channel string, ids ...string) error {
	_, mark, err := s.ServersOf(ctx, fakeslack.TeamID, channel)
	if err != nil {
		return err
	}
	return s.AssignServers(ctx, Actor, fakeslack.TeamID, channel, mark, ids)
}

var server = settings.Kind{Name: settings.Remote, Fields: []settings.Field{{Name: "slug"}, {Name: "endpoint"}, {Name: "token", Secret: true}}}

func WorkingServer(ctx context.Context, s *settings.Store, slug, label string, forMembers bool) (settings.Connection, error) {
	c, err := Connect(ctx, s, server, label, map[string]any{"slug": slug, "endpoint": "https://" + slug + ".invalid/mcp"}, settings.Credential{"token": "synthetic-bearer-token"})
	if err != nil {
		return c, err
	}
	if err := s.ListTools(ctx, c, []settings.FoundTool{{Name: "read_page", Class: settings.ReadOnly, Hash: "1", Input: []byte(`{"type":"object"}`)}}); err != nil {
		return c, err
	}
	listed, err := s.Server(ctx, c)
	if err != nil {
		return c, err
	}
	shown := map[string]string{"read_page": listed.Shown(listed.Tools[0])}
	if err := s.SavePermissions(ctx, Actor, fakeslack.TeamID, c.ID, settings.Permissions{Auto: true, Seen: shown, Picked: []string{"read_page"}}); err != nil || !forMembers {
		return c, err
	}
	return c, s.OpenToMembers(ctx, Actor, fakeslack.TeamID, c.ID, true)
}

func GiveWithNote(ctx context.Context, s *settings.Store, channel, label, note string) error {
	all, err := s.Connections(ctx, fakeslack.TeamID)
	if err != nil {
		return err
	}
	i := slices.IndexFunc(all, func(c settings.Connection) bool { return c.Label == label })
	if i < 0 {
		return fmt.Errorf("there is no connection %q", label)
	}
	if _, err := s.SaveConnection(ctx, Actor, fakeslack.TeamID, all[i].ID, server, settings.Edit{Note: &note}); err != nil {
		return err
	}
	return GiveServers(ctx, s, channel, all[i].ID)
}
