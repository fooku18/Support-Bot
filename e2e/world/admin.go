package world

import (
	"context"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/settings"
)

type Admin struct{ World *World }

func (a Admin) choose(channel string, edit func(c *settings.Choices)) error {
	return rig.Choose(context.Background(), a.World.Settings, channel, edit)
}

func (a Admin) Enable(channel string, on bool) error {
	c, err := a.World.Settings.Channel(context.Background(), fakeslack.TeamID, channel)
	if err != nil {
		return err
	}
	if on {
		return rig.TurnOn(context.Background(), a.World.Settings, channel, c.Name)
	}
	return a.World.Settings.TurnOff(context.Background(), rig.Actor, fakeslack.TeamID, channel)
}

func (a Admin) Model(channel, key string) error {
	return a.choose(channel, func(c *settings.Choices) { c.Model = key })
}

func (a Admin) Prompt(channel, text string) error {
	return a.choose(channel, func(c *settings.Choices) { c.Instructions = text })
}

func (a Admin) Budget(channel, usd string) error {
	_, err := a.World.Settings.SetBudget(context.Background(), rig.Actor, fakeslack.TeamID, channel, usd, nil)
	return err
}

func (a Admin) Replies(channel string, inThreads, toNewMessages bool) error {
	return a.choose(channel, func(c *settings.Choices) { c.AutoReplies, c.NewThreads = inThreads, toNewMessages })
}

func (a Admin) ModelID(key string) string { return models[key] }

func (a Admin) DefaultModel() string { return "sonnet" }

func (a Admin) AlternateModel() string { return "opus" }

var models = map[string]string{"sonnet": "claude-sonnet-5-5", "opus": "claude-opus-5-5"}
