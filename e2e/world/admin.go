package world

import (
	"context"
	"errors"

	"lumi/e2e/fakeslack"
	"lumi/internal/settings"
)

type Admin struct{ World *World }

func (a Admin) change(channel string, f func(c *settings.Channel)) error {
	c, err := a.World.Settings.Channel(context.Background(), fakeslack.TeamID, channel)
	if err != nil {
		return err
	}
	f(&c)
	return a.World.Settings.SaveChannel(context.Background(), c)
}

func (a Admin) Enable(channel string, on bool) error {
	return a.change(channel, func(c *settings.Channel) { c.Enabled = on })
}

func (a Admin) Model(channel, key string) error {
	return a.change(channel, func(c *settings.Channel) { c.Model = key })
}

func (a Admin) Prompt(channel, text string) error {
	return a.change(channel, func(c *settings.Channel) { c.Instructions = text })
}

func (a Admin) Budget(string, string) error { return errors.New("channels have no budget yet") }

func (a Admin) ModelID(key string) string { return models[key] }

func (a Admin) DefaultModel() string { return "sonnet" }

func (a Admin) AlternateModel() string { return "opus" }

var models = map[string]string{"sonnet": "claude-sonnet-5-5", "opus": "claude-opus-5-5"}
