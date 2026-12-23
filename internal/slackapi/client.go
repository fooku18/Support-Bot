package slackapi

import (
	"context"
	"encoding/json"
	"slices"
	"time"

	"lumi/internal/slacktransport"
)

type Client struct {
	transport *slacktransport.Transport
	token     string
}

func New(t *slacktransport.Transport, token string) *Client {
	return &Client{transport: t, token: token}
}

type Identity struct {
	TeamID string `json:"team_id"`
	Team   string `json:"team"`
	UserID string `json:"user_id"`
	BotID  string `json:"bot_id"`
}

type Channel struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	IsPrivate  bool   `json:"is_private"`
	IsArchived bool   `json:"is_archived"`
	IsMember   bool   `json:"is_member"`
	sharing
}

type User struct {
	ID       string `json:"id"`
	TeamID   string `json:"team_id"`
	Name     string `json:"name"`
	RealName string `json:"real_name"`
	Deleted  bool   `json:"deleted"`
	IsBot    bool   `json:"is_bot"`
	Guest    bool   `json:"is_restricted"`
	Limited  bool   `json:"is_ultra_restricted"`
	Admin    bool   `json:"is_admin"`
	Owner    bool   `json:"is_owner"`
	TZ       string `json:"tz"`
	Grid     struct {
		Teams []string `json:"teams"`
	} `json:"enterprise_user"`
	Profile struct {
		DisplayName string `json:"display_name"`
		RealName    string `json:"real_name"`
		Title       string `json:"title"`
		Email       string `json:"email"`
	} `json:"profile"`
}

type Message struct {
	Type        string                `json:"type"`
	Subtype     string                `json:"subtype"`
	TS          string                `json:"ts"`
	ThreadTS    string                `json:"thread_ts"`
	ReplyCount  int                   `json:"reply_count"`
	User        string                `json:"user"`
	BotID       string                `json:"bot_id"`
	AppID       string                `json:"app_id"`
	Username    string                `json:"username"`
	BotProfile  struct{ Name string } `json:"bot_profile"`
	Text        string                `json:"text"`
	Blocks      json.RawMessage       `json:"blocks"`
	Attachments json.RawMessage       `json:"attachments"`
	Files       []File                `json:"files"`
	Metadata    Metadata              `json:"metadata"`
}

func (m Message) Deleted() bool { return m.Subtype == "tombstone" }

const AnswerEvent = "lumi_answer"

type Metadata struct {
	EventType    string          `json:"event_type"`
	EventPayload json.RawMessage `json:"event_payload"`
}

func (m Message) HasFile(id string) bool {
	return slices.ContainsFunc(m.Files, func(f File) bool { return f.ID == id })
}

const readDeadline = 20 * time.Second

func (c *Client) read(ctx context.Context, method string, params slacktransport.Params, out any) error {
	ctx, cancel := context.WithTimeout(ctx, readDeadline)
	defer cancel()
	for attempt := 0; ; attempt++ {
		err := c.transport.Call(ctx, c.token, method, params, out)
		if err == nil || attempt == 2 || ctx.Err() != nil {
			return err
		}
		wait := time.Duration(attempt+1) * 300 * time.Millisecond
		if asked := slacktransport.RetryAfter(err); asked > 0 {
			wait = asked
		} else if !slacktransport.Unknown(err) {
			return err
		}
		if deadline, _ := ctx.Deadline(); time.Until(deadline) < wait {
			return err
		}
		select {
		case <-ctx.Done():
			return err
		case <-time.After(wait):
		}
	}
}

func (c *Client) Identity(ctx context.Context) (Identity, error) {
	var out Identity
	err := c.read(ctx, "auth.test", nil, &out)
	return out, err
}

func (c *Client) Channel(ctx context.Context, id string) (Channel, error) {
	var out struct{ Channel Channel }
	err := c.read(ctx, "conversations.info", slacktransport.Params{"channel": id}, &out)
	return out.Channel, err
}

func (c *Client) Flags(ctx context.Context, channel string) (name string, flags map[string]bool, err error) {
	var out struct{ Channel map[string]any }
	if err := c.read(ctx, "conversations.info", slacktransport.Params{"channel": channel}, &out); err != nil {
		return "", nil, err
	}
	name, _ = out.Channel["name"].(string)
	flags = map[string]bool{}
	for flag, value := range out.Channel {
		if on, ok := value.(bool); ok {
			flags[flag] = on
		}
	}
	return name, flags, nil
}

func (c *Client) User(ctx context.Context, id string) (User, error) {
	var out struct{ User User }
	err := c.read(ctx, "users.info", slacktransport.Params{"user": id}, &out)
	return out.User, err
}

func (c *Client) UserByEmail(ctx context.Context, email string) (User, error) {
	var out struct{ User User }
	err := c.read(ctx, "users.lookupByEmail", slacktransport.Params{"email": email}, &out)
	return out.User, err
}

func (u User) FullMember(team string) bool {
	return (u.TeamID == team || slices.Contains(u.Grid.Teams, team)) && !u.Deleted && !u.IsBot && !u.Guest && !u.Limited
}

func (c *Client) IsMember(ctx context.Context, channel, user string) (bool, error) {
	cursor := ""
	for range 100 {
		var out struct {
			Members []string
			Next    struct {
				Cursor string `json:"next_cursor"`
			} `json:"response_metadata"`
		}
		if err := c.read(ctx, "conversations.members", slacktransport.Params{"channel": channel, "limit": 1000, "cursor": cursor}, &out); err != nil {
			return false, err
		}
		for _, m := range out.Members {
			if m == user {
				return true, nil
			}
		}
		if cursor = out.Next.Cursor; cursor == "" {
			return false, nil
		}
	}
	return false, &slacktransport.Error{Method: "conversations.members", Code: "too_many_pages", Unknown: true}
}

func (c *Client) Message(ctx context.Context, channel, thread, ts string) (Message, bool, error) {
	var out struct{ Messages []Message }
	err := c.read(ctx, "conversations.replies", slacktransport.Params{
		"channel": channel, "ts": thread, "oldest": ts, "latest": ts, "inclusive": true, "limit": 2,
	}, &out)
	if slacktransport.Code(err) == "thread_not_found" {
		return Message{}, false, nil
	}
	if err != nil {
		return Message{}, false, err
	}
	for _, m := range out.Messages {
		if m.TS == thread && m.Deleted() {
			break
		}
		if m.TS == ts {
			return m, true, nil
		}
	}
	return Message{}, false, nil
}

func (c *Client) Permalink(ctx context.Context, channel, ts string) (string, error) {
	var out struct{ Permalink string }
	err := c.read(ctx, "chat.getPermalink", slacktransport.Params{"channel": channel, "message_ts": ts}, &out)
	return out.Permalink, err
}

const perPage = 200

func (c *Client) Replies(ctx context.Context, channel, root, oldest, latest string, pages int) (all []Message, complete bool, err error) {
	return c.messages(ctx, "conversations.replies", slacktransport.Params{"channel": channel, "ts": root, "oldest": oldest, "latest": latest}, pages)
}

func (c *Client) History(ctx context.Context, channel, oldest, latest string, pages int) (all []Message, complete bool, err error) {
	return c.messages(ctx, "conversations.history", slacktransport.Params{"channel": channel, "oldest": oldest, "latest": latest}, pages)
}

func (c *Client) messages(ctx context.Context, method string, params slacktransport.Params, pages int) (all []Message, complete bool, err error) {
	params["inclusive"], params["limit"], params["include_all_metadata"] = true, perPage, true
	seen := map[string]bool{}
	cursor := ""
	for range pages {
		var out struct {
			Messages []Message
			Next     struct {
				Cursor string `json:"next_cursor"`
			} `json:"response_metadata"`
		}
		params["cursor"] = cursor
		if err := c.read(ctx, method, params, &out); err != nil {
			return nil, false, err
		}
		for _, m := range out.Messages {
			if !seen[m.TS] {
				seen[m.TS] = true
				all = append(all, m)
			}
		}
		if cursor = out.Next.Cursor; cursor == "" {
			return all, true, nil
		}
	}
	return all, false, nil
}

func (c *Client) Thread(ctx context.Context, channel, root, oldest string) ([]Message, error) {
	all, _, err := c.Replies(ctx, channel, root, oldest, "", 20)
	return all, err
}
