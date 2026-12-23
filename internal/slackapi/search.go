package slackapi

import (
	"context"
	"encoding/json"
	"regexp"
	"strings"
	"time"

	"lumi/internal/slacktransport"
)

type Hit struct {
	Channel     string          `json:"channel_name"`
	ChannelID   string          `json:"channel_id"`
	Author      string          `json:"author_name"`
	AuthorID    string          `json:"author_user_id"`
	Bot         bool            `json:"is_author_bot"`
	TS          string          `json:"message_ts"`
	Text        string          `json:"content"`
	Permalink   string          `json:"permalink"`
	Blocks      json.RawMessage `json:"blocks"`
	Attachments json.RawMessage `json:"attachments"`
}

const hitsPerPage = 20

func (c *Client) Search(ctx context.Context, action, query, cursor string) (hits []Hit, next string, err error) {
	params := slacktransport.Params{
		"query": inclusive(query), "action_token": action, "channel_types": []string{"public_channel"}, "content_types": []string{"messages"},
		"include_bots": true, "include_message_blocks": true, "limit": hitsPerPage,
	}
	if cursor != "" {
		params["cursor"] = cursor
	}
	var out struct {
		Results struct{ Messages *[]json.RawMessage }
		Next    struct {
			Cursor string `json:"next_cursor"`
		} `json:"response_metadata"`
	}
	if err := c.transport.CallJSON(ctx, c.token, "assistant.search.context", params, &out); err != nil {
		return nil, "", err
	}
	if out.Results.Messages == nil {
		return nil, "", &slacktransport.Error{Method: "assistant.search.context", Code: "body", Unknown: true}
	}
	for _, raw := range *out.Results.Messages {
		var h Hit
		if json.Unmarshal(raw, &h) == nil && inChannel.MatchString(h.ChannelID) && timestamp.MatchString(h.TS) {
			if u, ok := onSlack(h.Permalink); ok {
				h.Permalink = u.String()
			} else {
				h.Permalink = ""
			}
			hits = append(hits, h)
		}
	}
	return hits, out.Next.Cursor, nil
}

func (h Hit) Content() string {
	m := Message{Text: h.Text, Blocks: h.Blocks, Attachments: h.Attachments}
	if !h.Bot && strings.TrimSpace(h.Text) != "" {
		m.Blocks = nil
	}
	return strings.TrimSpace(unprintable.ReplaceAllString(m.Content(), " "))
}

var (
	inChannel = regexp.MustCompile(`^[CG][A-Z0-9]{1,31}$`)
	dateBound = regexp.MustCompile(`(?i)((?:^|\s)(?:(after)|before):)(\d{4}-\d{2}-\d{2})\b`)
)

func inclusive(query string) string {
	return dateBound.ReplaceAllStringFunc(query, func(bound string) string {
		m := dateBound.FindStringSubmatch(bound)
		day, err := time.Parse(time.DateOnly, m[3])
		if err != nil {
			return bound
		}
		if m[2] != "" {
			return m[1] + day.AddDate(0, 0, -1).Format(time.DateOnly)
		}
		return m[1] + day.AddDate(0, 0, 1).Format(time.DateOnly)
	})
}
