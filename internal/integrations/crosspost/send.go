package crosspost

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"

	"lumi/internal/access"
	"lumi/internal/effect"
	"lumi/internal/render"
	"lumi/internal/slackapi"
	"lumi/internal/slacktransport"
	"lumi/internal/tool"
)

const (
	linkTime    = 5 * time.Second
	longestWait = 20 * time.Second
	forAnswer   = time.Minute
)

type outcome struct {
	channel, ts, link string
	failed            string
	unsure            bool
}

func (p Poster) post(ctx context.Context, r tool.Request, _ input) (tool.Result, error) {
	var c card
	if err := json.Unmarshal(r.Asked.Frozen, &c); err != nil || r.Answer == nil {
		return tool.Result{}, tool.NotDone("there is no card to this call")
	}
	if len(c.Offered) > 0 {
		return c.picked(r)
	}
	until := p.Now().Add(min(r.Left, longest) - forAnswer)
	crossing := p.crossing(r, c)
	var all []outcome
	for i, channel := range c.Chosen {
		mayWait := func(d time.Duration) bool { return !p.Now().Add(d).After(until) }
		send := func() (access.Posted, error) {
			return p.once(ctx, r, c, crossing, channel, func() bool { return i == 0 || mayWait(0) })
		}
		posted, err := send()
		if wait := slacktransport.RetryAfter(err); wait > 0 && wait <= longestWait && mayWait(wait) {
			p.Sleep(ctx, wait)
			crossing = p.crossing(r, c)
			posted, err = send()
		}
		if ctx.Err() != nil {
			return tool.Result{}, ctx.Err()
		}
		all = append(all, p.outcome(ctx, r, c, channel, posted, err))
	}
	if !c.Several {
		return all[0].alone()
	}
	return told(all)
}

const ledger = "cross-post:"

func (p Poster) once(ctx context.Context, r tool.Request, c card, crossing *access.Crossing, channel string, inTime func() bool) (access.Posted, error) {
	return p.Guard.Once(context.WithoutCancel(ctx), effect.Effect{Key: ledger + r.Run + ":" + r.Call + ":" + channel, Do: func(whole context.Context) (any, error) {
		if ctx.Err() != nil {
			return nil, effect.NotDone(ctx.Err())
		}
		if !inTime() {
			return nil, effect.NotDone(refused{code: noTime})
		}
		ts, err := crossing.Post(whole, channel, access.Message{
			Text:     c.Body,
			Blocks:   []any{render.Section(render.Mrkdwn(c.Body)), render.Context(c.Origin)},
			Metadata: &slackapi.Metadata{EventType: "lumi_cross_post", EventPayload: json.RawMessage(`{"run_id":"` + r.Run + `"}`)},
		})
		if err == nil && ts == "" {
			err = errors.New("slack did not say which message it posted")
		}
		return ts, err
	}})
}

func (p Poster) outcome(ctx context.Context, r tool.Request, c card, channel string, posted access.Posted, err error) outcome {
	out := outcome{channel: channel, ts: posted.ID}
	switch {
	case err == nil:
		if posted.Fresh {
			p.note(r, "sent", channel, "ts", out.ts)
		}
		if len(c.Chosen) <= oneByOne {
			out.link = p.link(ctx, r, out)
		}
	case access.MayStand(err):
		out.unsure = true
		p.note(r, "uncertain", channel, "error", err)
	default:
		out.failed = refusal(err).code
		if slacktransport.RetryAfter(err) > 0 {
			out.failed = rateLimited
		} else if access.PostRefused(err) {
			out.failed = slackSays(slacktransport.Code(err))
		}
		p.note(r, "failed", channel, "reason", out.failed, "error", err)
	}
	return out
}

func slackSays(code string) string {
	switch {
	case code == "missing_scope" || code == "not_in_channel":
		return access.MissingScope
	case strings.HasPrefix(code, "restricted_action"), slices.Contains([]string{"channel_not_found", "is_archived", "channel_is_archived", "team_access_not_granted", "ekm_access_denied"}, code):
		return access.ChannelUnavailable
	}
	return slackRefused
}

func (p Poster) link(ctx context.Context, r tool.Request, posted outcome) string {
	ctx, cancel := context.WithTimeout(ctx, linkTime)
	defer cancel()
	slack, err := p.Guard.Slack(ctx, r.Team)
	if err != nil {
		return ""
	}
	link, _ := slack.Permalink(ctx, posted.channel, posted.ts)
	return link
}

type sent struct {
	Posted  bool   `json:"posted"`
	Channel string `json:"channel"`
	Link    string `json:"link,omitempty"`
	Tell    string `json:"tell"`
}

func (o outcome) alone() (tool.Result, error) {
	where := references([]string{o.channel})
	switch {
	case o.unsure:
		return tool.Result{Text: "Slack did not confirm whether the message was posted in " + where + ". It is never posted again on its own: tell the requester to check " + where + " before asking again.", Error: true}, nil
	case o.failed != "":
		return tool.Result{Text: "Nothing was posted. " + because(o.failed), Error: true}, nil
	}
	tell := "Tell the requester it was posted in " + where
	if o.link != "" {
		tell += " and give the link " + o.link
	}
	return tool.JSON(sent{Posted: true, Channel: where, Link: o.link, Tell: tell + "."})
}

type report struct {
	Result string `json:"result"`
	Tell   string `json:"tell"`
}

func told(all []outcome) (tool.Result, error) {
	var posted, unsure []string
	var not []verdict
	for _, o := range all {
		switch {
		case o.unsure:
			unsure = append(unsure, o.channel)
		case o.failed != "":
			not = append(not, verdict{o.channel, o.failed})
		default:
			line := "- " + references([]string{o.channel})
			if o.link != "" {
				line += ": " + o.link
			}
			posted = append(posted, line)
		}
	}
	var lines []string
	if len(posted) > 0 {
		lines = append(lines, "Posted in:", strings.Join(posted, "\n"))
	}
	if len(not) > 0 {
		lines = append(lines, "Not posted in:", grouped(not))
	}
	if len(unsure) > 0 {
		lines = append(lines, "Not confirmed by Slack, so the message may or may not be there. Check these channels before you ask again:", "- "+references(unsure))
	}
	return tool.JSON(report{strings.Join(lines, "\n"), "Repeat this result to the requester completely, with every channel, link and reason. Nothing of it is posted again on its own."})
}

func (p Poster) Aside(ctx context.Context, run string) string {
	keys, err := p.Guard.Effects.Begun(ctx, ledger+run+":")
	if err != nil {
		p.Log.Warn("a notice goes without the channels of a cross-post", "run", run, "error", err)
	}
	if len(keys) == 0 {
		return ""
	}
	var channels []string
	for _, key := range keys {
		if id := key[strings.LastIndex(key, ":")+1:]; !slices.Contains(channels, id) {
			channels = append(channels, id)
		}
	}
	return "The message may already be in " + references(channels) + "."
}
