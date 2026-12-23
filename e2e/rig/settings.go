package rig

import (
	"context"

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

func (r *Rig) UsedIn(label string) string {
	r.T.Helper()
	all, err := r.Settings.Connections(r.T.Context(), fakeslack.TeamID)
	r.Must(err)
	for _, c := range all {
		if c.Label == label {
			return c.UsedIn
		}
	}
	r.T.Fatalf("there is no connection %q", label)
	return ""
}

func GiveServers(ctx context.Context, s *settings.Store, channel string, ids ...string) error {
	_, mark, err := s.ServersOf(ctx, fakeslack.TeamID, channel)
	if err != nil {
		return err
	}
	return s.AssignServers(ctx, Actor, fakeslack.TeamID, channel, mark, ids)
}
