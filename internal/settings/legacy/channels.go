package legacy

import (
	"cmp"
	"context"
	"encoding/json"
	"maps"
	"slices"
	"strings"

	"lumi/internal/settings"
)

func choices(channel string) string {
	out := ""
	for _, c := range [][2]string{{"text", "prompt_assignments"}, {"model_key", "model_assignments"}, {"model_key", "planning_model_assignments"}, {"model_key", "coding_model_assignments"}, {"effort", "effort_assignments"}} {
		out += ", coalesce((select c." + c[0] + " from " + c[1] + " c where c.team_id = a.team_id and c.channel_id = " + channel + "), '')"
	}
	return out
}

func (m *mover) takeWorkspaces(ctx context.Context) error {
	var names []string
	crossPosts := 0
	err := m.each(ctx, "select a.team_id, a.team_name, a.bot_user_id, a.bot_id, coalesce(a.bot_token_enc, ''), a.scopes, a.installed_by, coalesce(a.installed_at, a.updated_at), exists (select 1 from workspace_cross_posts c where c.team_id = a.team_id)"+
		choices("''")+" from installations a order by a.team_id", func(scan scanner) error {
		var w settings.Workspace
		var sealed string
		var installed int64
		if err := scan(&w.TeamID, &w.Name, &w.BotUserID, &w.BotID, &sealed, &w.Scopes, &w.InstalledBy, &installed, &w.CrossPost,
			&w.Instructions, &w.Model, &w.PlanningModel, &w.CodingModel, &w.Effort); err != nil {
			return err
		}
		shown := cmp.Or(w.Name, w.TeamID)
		token, ok := unseal(m.key, sealed, w.TeamID)
		if !ok {
			m.stays("The bot token of %s: %s. Install the app there again.", shown, unopened(sealed))
		}
		if w.CrossPost {
			crossPosts++
		}
		m.workspaces[w.TeamID] = shown
		names = append(names, shown)
		m.look(shown, w.Defaults)
		if err := m.put(ctx, `insert into workspaces (team_id, name, bot_user_id, bot_id, bot_token, scopes, installed_by, installed_at, cross_post, instructions, model, planning_model, coding_model, effort)
			values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
			w.TeamID, w.Name, w.BotUserID, w.BotID, m.Box.Seal(token, w.TeamID), w.Scopes, w.InstalledBy, moment(installed), w.CrossPost,
			w.Instructions, w.Model, w.PlanningModel, w.CodingModel, w.Effort); err != nil {
			return err
		}
		return m.put(ctx, settings.AddDirect, w.TeamID)
	})
	if len(names) > 0 {
		m.comes("%s with bot token and defaults: %s. Cross-posting is on in %d.", count(len(names), "workspace", "workspaces"), strings.Join(names, ", "), crossPosts)
	}
	return err
}

func unopened(sealed string) string {
	if sealed == "" {
		return "the old store has none"
	}
	return "it does not open, so it was stored with an earlier key or is damaged"
}

func (m *mover) takeTrustedBots(ctx context.Context) error {
	n := 0
	err := m.each(ctx, "select team_id, bot_id, trusted_bot_senders_json from installations order by team_id", func(scan scanner) error {
		var team, self, raw string
		if err := scan(&team, &self, &raw); err != nil {
			return err
		}
		var senders []struct {
			BotID       string   `json:"botId"`
			ChannelIDs  []string `json:"channelIds"`
			AllChannels bool     `json:"allChannels"`
		}
		if json.Unmarshal([]byte(raw), &senders) != nil {
			m.stays("The list of trusted bots in %s %s", m.workspaces[team], damaged)
			return nil
		}
		for _, s := range senders {
			bot, err := settings.TrustedBot{BotID: s.BotID, Everywhere: s.AllChannels, Channels: s.ChannelIDs}.Clean(self)
			if err != nil {
				m.stays("The trusted bot %s in %s: %s", s.BotID, m.workspaces[team], err)
				continue
			}
			if err := m.put(ctx, "insert into trusted_bots (team_id, bot_id, everywhere, channels) values ($1, $2, $3, $4)", team, bot.BotID, bot.Everywhere, bot.Channels); err != nil {
				return err
			}
			n++
		}
		return nil
	})
	if n > 0 {
		m.comes("%s.", count(n, "trusted bot", "trusted bots"))
	}
	return err
}

func (m *mover) takeChannels(ctx context.Context) error {
	on, off := 0, 0
	err := m.each(ctx, `select a.team_id, a.channel_id, a.name, a.is_private, a.enabled, a.is_test,
		coalesce((select r.auto_replies from channel_reply_settings r where r.team_id = a.team_id and r.channel_id = a.channel_id), 1),
		exists (select 1 from channel_new_threads n where n.team_id = a.team_id and n.channel_id = a.channel_id)`+choices("a.channel_id")+`
		from channels a join installations i on i.team_id = a.team_id order by a.team_id, a.channel_id`, func(scan scanner) error {
		var team, id, name string
		var private, enabled, test, replies, threads bool
		var d settings.Defaults
		if err := scan(&team, &id, &name, &private, &enabled, &test, &replies, &threads, &d.Instructions, &d.Model, &d.PlanningModel, &d.CodingModel, &d.Effort); err != nil {
			return err
		}
		if enabled {
			on++
		} else {
			off++
		}
		m.channels[team+"/"+id] = name
		m.look(m.channel(team, id), d)
		return m.put(ctx, `insert into channels (team_id, channel_id, name, private, enabled, test, auto_replies, new_threads, instructions, model, planning_model, coding_model, effort)
			values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
			team, id, name, private, enabled, test, replies, threads, d.Instructions, d.Model, d.PlanningModel, d.CodingModel, d.Effort)
	})
	if on+off > 0 {
		m.comes("%s, %d of them on.", count(on+off, "channel", "channels"), on)
	}
	if on > 0 {
		m.then("A channel shared with another organization stays silent until an administrator confirms it once. Turn it off and on again in the settings, or wait until somebody mentions the bot there: then the first page of the settings names it. The old store does not say which channels are shared: look at the %s that are on.", count(on, "channel", "channels"))
	}
	for _, model := range slices.Sorted(maps.Keys(m.missing)) {
		m.then("Choose another model than %q, or add it to MODEL_CATALOG: this deployment does not offer it, so the default model works instead. It is set for %s.", model, strings.Join(m.missing[model], ", "))
	}
	return err
}

func (m *mover) look(where string, d settings.Defaults) {
	for _, model := range []string{d.Model, d.PlanningModel, d.CodingModel} {
		if model != "" && !m.Offers(model) && !slices.Contains(m.missing[model], where) {
			m.missing[model] = append(m.missing[model], where)
		}
	}
}

func (m *mover) takeNotes(ctx context.Context) error {
	n := 0
	if err := m.each(ctx, "select a.team_id, a.channel_id, a.id, a.entry_json from channel_memory a join channels c on c.team_id = a.team_id and c.channel_id = a.channel_id order by a.team_id, a.channel_id, a.id", func(scan scanner) error {
		var team, channel, raw string
		var id int
		if err := scan(&team, &channel, &id, &raw); err != nil {
			return err
		}
		var note struct {
			Text, Creator, Editor, ThreadTS, MessageTS string
			LastConfirmedAt                            int64
		}
		if json.Unmarshal([]byte(raw), &note) != nil || note.Text == "" {
			m.stays("The note #%d of %s %s", id, m.channel(team, channel), damaged)
			return nil
		}
		n++
		return m.put(ctx, "insert into channel_notes (team_id, channel_id, id, text, created_by, confirmed_by, confirmed_at, thread_ts, source_ts) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
			team, channel, id, note.Text, note.Creator, note.Editor, moment(note.LastConfirmedAt), note.ThreadTS, note.MessageTS)
	}); err != nil {
		return err
	}
	if n > 0 {
		m.comes("%s of channels.", count(n, "note", "notes"))
	}
	return m.each(ctx, "select team_id, channel_id, next_id from channel_memory_state", func(scan scanner) error {
		var team, channel string
		var next int
		if err := scan(&team, &channel, &next); err != nil {
			return err
		}
		return m.put(ctx, "update channels set next_note = $3 where team_id = $1 and channel_id = $2", team, channel, next)
	})
}
