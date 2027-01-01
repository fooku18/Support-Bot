package fakeslack

import (
	"fmt"
	"maps"
	"net/url"
	"slices"
	"strings"
)

func userView(u *User) reply {
	view := reply{
		"id": u.ID, "team_id": u.Team, "name": u.Name, "real_name": u.RealName, "deleted": u.Deleted, "is_bot": u.Bot,
		"is_restricted": u.Guest, "is_ultra_restricted": false, "is_admin": u.Admin, "is_owner": false, "tz": "Europe/Berlin", "tz_label": "Central European Time", "tz_offset": 3600,
		"profile": reply{"display_name": u.Name, "real_name": u.RealName, "title": u.Title, "email": u.Email},
	}
	if len(u.Grid) > 0 {
		view["enterprise_user"] = reply{"id": u.ID, "enterprise_id": "E0E2EGRID1", "teams": u.Grid}
	}
	maps.Copy(view, u.Flags)
	maps.DeleteFunc(view, func(_ string, v any) bool { return v == nil })
	return view
}

func directView(c *Channel) reply {
	return reply{"id": c.ID, "created": 1700000000, "is_archived": false, "is_im": true, "user": c.Members[0], "context_team_id": TeamID, "is_open": true, "priority": 0}
}

func channelView(c *Channel) reply {
	member := slices.Contains(c.Members, BotUser)
	view := reply{
		"id": c.ID, "name": c.Name, "name_normalized": c.Name, "is_channel": !c.Private, "is_group": c.Private, "is_im": false, "is_mpim": false,
		"is_private": c.Private, "is_archived": c.Archived, "is_member": member, "is_general": false, "is_shared": c.Shared, "is_ext_shared": c.Shared,
		"is_org_shared": false, "is_pending_ext_shared": false, "is_read_only": false, "context_team_id": TeamID, "shared_team_ids": []string{TeamID},
		"num_members": len(c.Members), "topic": reply{"value": c.Topic}, "purpose": reply{"value": ""},
	}
	if c.Direct {
		view = directView(c)
	}
	maps.Copy(view, c.Flags)
	maps.DeleteFunc(view, func(_ string, v any) bool { return v == nil })
	return view
}

func (s *Slack) fileView(f *File) reply {
	name := url.PathEscape(f.Name)
	mode := f.Mode
	if mode == "" {
		mode = "hosted"
	}
	return reply{
		"id": f.ID, "name": f.Name, "title": f.Name, "mimetype": f.MIME, "filetype": extension(f.Name), "pretty_type": extension(f.Name),
		"mode": mode, "is_external": f.External, "external_type": "", "file_access": "visible", "size": f.size(), "user": f.User, "user_team": TeamID, "editable": false,
		"url_private":          fmt.Sprintf("https://files.slack.com/files-pri/%s-%s/%s", TeamID, f.ID, name),
		"url_private_download": fmt.Sprintf("https://files.slack.com/files-pri/%s-%s/download/%s", TeamID, f.ID, name),
		"permalink":            fmt.Sprintf("https://e2e.slack.com/files/%s/%s/%s", f.User, f.ID, name),
		"created":              1700000000, "timestamp": 1700000000, "is_public": true, "public_url_shared": false,
		"channels": s.channelsOf(f), "shares": s.shares(f),
	}
}

func (s *Slack) channelsOf(f *File) []string {
	out := []string{}
	for _, id := range slices.Sorted(maps.Keys(s.channels)) {
		for _, m := range s.channels[id].messages {
			if slices.Contains(m.Files, f) && !m.Deleted {
				out = append(out, id)
				break
			}
		}
	}
	return out
}

func (s *Slack) shares(f *File) reply {
	public := reply{}
	for _, id := range s.channelsOf(f) {
		rows := []reply{}
		for _, m := range s.channels[id].messages {
			if slices.Contains(m.Files, f) && !m.Deleted {
				rows = append(rows, reply{"ts": m.TS, "thread_ts": m.ThreadTS, "channel_name": s.channels[id].Name, "team_id": TeamID})
			}
		}
		public[id] = rows
	}
	return reply{"public": public}
}

func extension(name string) string {
	if i := strings.LastIndexByte(name, '.'); i >= 0 {
		return strings.ToLower(name[i+1:])
	}
	return "text"
}

func (s *Slack) messageView(m *Message, metadata bool) reply {
	v := reply{"type": "message", "ts": m.TS, "text": m.Text, "team": TeamID}
	if m.User != "" {
		v["user"] = m.User
	} else if m.BotID != "" {
		v["subtype"] = "bot_message"
	}
	if m.BotID != "" {
		app, name := AppID, "lumi"
		if m.BotID != BotID {
			app, name = "A"+m.BotID[1:], m.BotName
		}
		v["bot_id"] = m.BotID
		v["app_id"] = app
		v["bot_profile"] = reply{"id": m.BotID, "app_id": app, "name": name, "team_id": TeamID}
	}
	if m.Subtype != "" {
		v["subtype"] = m.Subtype
	}
	if m.ThreadTS != "" {
		v["thread_ts"] = m.ThreadTS
	}
	if len(m.Blocks) > 0 {
		v["blocks"] = m.Blocks
	}
	if len(m.Attachments) > 0 {
		v["attachments"] = m.Attachments
	}
	if metadata && len(m.Metadata) > 0 {
		v["metadata"] = m.Metadata
	}
	if m.Edited {
		v["edited"] = reply{"user": m.User, "ts": m.TS}
	}
	if len(m.Files) > 0 {
		files := []reply{}
		for _, f := range m.Files {
			if f.Deleted {
				files = append(files, reply{"id": f.ID, "mode": "tombstone"})
				continue
			}
			if f.Foreign {
				files = append(files, reply{"id": f.ID, "mode": "file_access", "file_access": "check_file_info", "created": 0, "timestamp": 0})
				continue
			}
			files = append(files, s.fileView(f))
		}
		v["files"] = files
		v["upload"] = false
	}
	if len(m.Reactions) > 0 {
		list := []reply{}
		for _, name := range slices.Sorted(maps.Keys(m.Reactions)) {
			if users := m.Reactions[name]; len(users) > 0 {
				list = append(list, reply{"name": name, "users": users, "count": len(users)})
			}
		}
		v["reactions"] = list
	}
	return v
}
