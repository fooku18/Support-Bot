package fakeslack

import (
	"encoding/json"
	"fmt"
	"maps"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

func (s *Slack) Action(user string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.action(user)
}

func (s *Slack) action(user string) string {
	token := fmt.Sprintf("e2e-action-%d-%s", len(s.actions)+1, user)
	s.actions[token] = user
	return token
}

func (s *Slack) ExpireSearches() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for token := range s.actions {
		s.actions[token] = ""
	}
}

func (s *Slack) search(p url.Values) reply {
	user := s.users[s.actions[p.Get("action_token")]]
	switch {
	case slices.Contains(s.lacking, "search:read.public"):
		return failure("missing_scope")
	case user == nil:
		return failure("invalid_action_token")
	case p.Get("query") == "":
		return failure("invalid_arguments")
	}
	var kinds, content []string
	json.Unmarshal([]byte(p.Get("channel_types")), &kinds)
	json.Unmarshal([]byte(p.Get("content_types")), &content)
	limit, _ := strconv.Atoi(p.Get("limit"))
	if limit <= 0 || limit > 20 {
		limit = 20
	}
	if slices.Equal(content, []string{"channels"}) {
		rows := s.foundChannels(user, p.Get("query"))
		return reply{"ok": true, "results": reply{"messages": []reply{}, "files": []reply{}, "channels": rows[:min(limit, len(rows))], "users": []reply{}}, "response_metadata": reply{"next_cursor": ""}}
	}
	rows := []reply{}
	for _, id := range slices.Sorted(maps.Keys(s.channels)) {
		c := s.channels[id]
		member := slices.Contains(c.Members, user.ID)
		if c.Private && (!member || !slices.Contains(kinds, "private_channel")) || !c.Private && (user.Guest && !member || len(kinds) > 0 && !slices.Contains(kinds, "public_channel")) {
			continue
		}
		for _, m := range slices.Backward(c.messages) {
			if !m.Deleted && (m.BotID == "" || p.Get("include_bots") == "true") && slices.Contains(content, "messages") && matches(c, m, p.Get("query")) {
				rows = append(rows, s.hit(c, m, p.Get("include_message_blocks") == "true"))
			}
		}
	}
	start, _ := strconv.Atoi(p.Get("cursor"))
	start = min(start, len(rows))
	end, next := min(start+limit, len(rows)), ""
	if end < len(rows) {
		next = strconv.Itoa(end)
	}
	return reply{"ok": true, "results": reply{"messages": rows[start:end]}, "response_metadata": reply{"next_cursor": next}}
}

func (s *Slack) foundChannels(user *User, query string) []reply {
	rows := []reply{}
	for _, id := range slices.Sorted(maps.Keys(s.channels)) {
		c := s.channels[id]
		text := strings.ToLower(c.Name + " " + c.Topic)
		if c.Private || user.Guest && !slices.Contains(c.Members, user.ID) || slices.ContainsFunc(strings.Fields(strings.ToLower(query)), func(word string) bool { return !strings.Contains(text, word) }) {
			continue
		}
		link := "https://e2e.slack.com/archives/" + c.ID
		if c.FoundAt != "" {
			link = c.FoundAt
		}
		rows = append(rows, reply{
			"team_id": TeamID, "creator_user_id": "U0E2EADMIN", "creator_name": "admin", "name": c.Name, "topic": c.Topic, "purpose": "", "permalink": link,
			"channel_type": "public_channel", "date_created": 1735689600, "date_updated": 1735689700, "is_archived": c.Archived,
		})
	}
	return rows
}

func (s *Slack) hit(c *Channel, m *Message, blocks bool) reply {
	row := reply{
		"author_user_id": m.User, "team_id": TeamID, "channel_id": c.ID, "channel_name": c.Name, "message_ts": m.TS, "content": m.Text,
		"permalink": Permalink(c.ID, m.TS, m.ThreadTS), "is_author_bot": m.BotID != "", "context_messages": reply{"before": []reply{}, "after": []reply{}},
	}
	if u := s.users[m.User]; u != nil {
		row["author_name"] = u.RealName
	}
	if blocks && len(m.Blocks) > 0 {
		row["blocks"] = m.Blocks
	}
	if blocks && len(m.Attachments) > 0 {
		row["attachments"] = m.Attachments
	}
	return row
}

var modifier = regexp.MustCompile(`^(in|after|before|on):(?:<#([A-Z0-9]+)(?:\|[^>]*)?>|#?(\S+))$`)

func matches(c *Channel, m *Message, query string) bool {
	seconds, _, _ := strings.Cut(m.TS, ".")
	at, _ := strconv.ParseInt(seconds, 10, 64)
	day := time.Unix(at, 0).UTC().Format(time.DateOnly)
	text := strings.ToLower(m.Text + string(m.Blocks) + string(m.Attachments))
	for word := range strings.FieldsSeq(query) {
		fits := strings.Contains(text, strings.ToLower(word))
		if part := modifier.FindStringSubmatch(word); part != nil {
			switch part[1] {
			case "in":
				fits = part[2] == c.ID || part[3] == c.Name
			case "after":
				fits = day > part[3]
			case "before":
				fits = day < part[3]
			case "on":
				fits = day == part[3]
			}
		}
		if !fits {
			return false
		}
	}
	return true
}
