package slackapi

import (
	"context"
	"encoding/json"
	"slices"

	"lumi/internal/slacktransport"
)

const mostChannelPages = 50

type Place struct {
	ID, Name, Topic, Purpose string
	Flags                    map[string]bool
}

func (p *Place) UnmarshalJSON(raw []byte) error {
	var all map[string]any
	if err := json.Unmarshal(raw, &all); err != nil {
		return err
	}
	text := func(name string) string { return textOf(all[name]) }
	about := func(name string) string {
		inner, _ := all[name].(map[string]any)
		return textOf(inner["value"])
	}
	*p = Place{ID: text("id"), Name: text("name"), Topic: about("topic"), Purpose: about("purpose"), Flags: map[string]bool{}}
	for flag, value := range all {
		if on, ok := value.(bool); ok {
			p.Flags[flag] = on
		}
	}
	return nil
}

func textOf(v any) string {
	text, _ := v.(string)
	return text
}

func (p Place) Not(flags ...string) bool {
	return !slices.ContainsFunc(flags, func(name string) bool {
		on, known := p.Flags[name]
		return on || !known
	})
}

func (c *Client) Place(ctx context.Context, channel string) (Place, error) {
	var out struct{ Channel Place }
	err := c.read(ctx, "conversations.info", slacktransport.Params{"channel": channel}, &out)
	return out.Channel, err
}

func (c *Client) OwnPublic(ctx context.Context) ([]Place, error) {
	return own[Place](ctx, c, "public_channel")
}

func (c *Client) OwnChannels(ctx context.Context) ([]Channel, error) {
	all, err := own[Channel](ctx, c, "public_channel,private_channel")
	if err != nil {
		return nil, err
	}
	var out []Channel
	seen := map[string]bool{"": true}
	for _, one := range all {
		if !seen[one.ID] {
			seen[one.ID] = true
			out = append(out, one)
		}
	}
	return out, nil
}

func own[T any](ctx context.Context, c *Client, types string) (all []T, err error) {
	const method = "users.conversations"
	cursor := ""
	for range mostChannelPages {
		var out struct {
			Channels []T
			Next     struct {
				Cursor string `json:"next_cursor"`
			} `json:"response_metadata"`
		}
		if err := c.read(ctx, method, slacktransport.Params{"types": types, "exclude_archived": true, "limit": perPage, "cursor": cursor}, &out); err != nil {
			return nil, err
		}
		if out.Channels == nil {
			return nil, &slacktransport.Error{Method: method, Code: "body", Unknown: true}
		}
		all = append(all, out.Channels...)
		if cursor = out.Next.Cursor; cursor == "" {
			return all, nil
		}
	}
	return nil, &slacktransport.Error{Method: method, Code: "too_many_pages"}
}
