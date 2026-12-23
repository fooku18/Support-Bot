package crosspost

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"regexp"
	"slices"
	"strings"
	"time"

	"lumi/internal/access"
	"lumi/internal/redact"
	"lumi/internal/render"
	"lumi/internal/schema"
	"lumi/internal/slackapi"
	"lumi/internal/slacktransport"
	"lumi/internal/tool"
)

const (
	post         = "Post"
	cancel       = "Cancel"
	mostText     = 2000
	mostOfAnswer = 500
	threadPages  = 10
	linkTime     = 5 * time.Second
)

const (
	notInThread  = "channel_not_in_thread"
	noLink       = "source_link_unavailable"
	empty        = "text_empty"
	tooLong      = "text_too_long"
	slackRefused = "slack_refused"
	tryAgain     = "temporarily_unavailable"
)

var refusals = map[string]string{
	access.CrossPostOff:       "Cross-posting is off here. An admin can turn it on for the public channels of this workspace in its defaults.",
	access.SourceNotPublic:    "I can only cross-post from a public channel of this workspace that I am a member of.",
	access.RequesterRefused:   "Only full members of this workspace who are in this channel can cross-post from it.",
	access.SameChannel:        "That is this channel: answer here instead.",
	access.ChannelUnavailable: "I cannot post in that channel. I post only in public channels of this workspace that are not archived or restricted.",
	access.ChannelShared:      "That channel is shared beyond this workspace. I cross-post only to channels of this workspace.",
	access.ChannelGeneral:     "I do not cross-post to the workspace’s general channel.",
	access.MissingScope:       "I am not a member of that channel, and this Slack app cannot post in channels it has not joined. A workspace admin can add the `chat:write.public` scope to the Slack app and reinstall it in the workspace, or someone can invite me to that channel.",
	notInThread:               "That channel is not named in this thread. Ask the requester to pick it with Slack’s #channel autocomplete in their message.",
	noLink:                    "I could not get a link to this thread, so I cannot cross-post from it right now.",
	empty:                     "The summary is empty.",
	tooLong:                   "The summary is too long: the message may have at most 2,000 characters, the attribution line included. Shorten it and call the tool again.",
	slackRefused:              "Slack refused the post.",
	tryAgain:                  "I could not check the channels right now. Ask the requester to try again in a moment.",
}

type refused struct{ code string }

func (r refused) Error() string {
	return cmp.Or(refusals[r.code], "The cross-post was refused.")
}

func refusal(err error) refused {
	if known, ok := errors.AsType[refused](err); ok {
		return known
	}
	if denied, ok := errors.AsType[*access.Denied](err); ok {
		return refused{denied.Reason}
	}
	return refused{tryAgain}
}

type card struct {
	Target string `json:"target"`
	Body   string `json:"body"`
	Origin string `json:"origin"`
	Link   string `json:"link"`
}

type input struct{ Channel, Text string }

type poster struct {
	guard *access.Guard
	log   *slog.Logger
}

func Tool(guard *access.Guard, log *slog.Logger) tool.Tool {
	p := poster{guard, log}
	return tool.Asking(tool.Spec{
		Name:        "slack_cross_post",
		Description: "Post a short, self-contained summary as a new message in another public channel of this workspace, when the requester asks for it (for example to tell another team about an issue found here). The destination must be a channel reference (<#C…>) the requester picked with Slack's #channel autocomplete in their message or that appears elsewhere in this thread. For a bare channel name, ask the requester to pick the channel with # instead of guessing. Write the text for readers who did not see this thread, in Slack mrkdwn, at most about 1,800 characters; mentions of people or groups are posted as plain text and notify no one. An attribution line with the requester and a link to this thread is added. The requester sees the exact message on a card and must press " + post + "; you can't post it yourself. One channel per call. Private channels, direct messages and channels shared with other organizations are refused.",
		Writes:      true,
		Public:      true,
		Always:      true,
		Unsure:      "Slack did not confirm whether the message was posted. It is never posted again on its own: tell the requester to check the other channel before asking again.",
		Input: schema.Object(
			schema.Need("channel", schema.String("The destination channel reference from the thread, e.g. <#C0123456789>").Between(0, 200)),
			schema.Need("text", schema.String("The complete summary to post, standing on its own").Between(0, 4000)),
		),
	}, p.ask, p.post)
}

func (p poster) note(r tool.Request, outcome, target string, more ...any) {
	p.log.Info("cross-post", append([]any{"outcome", outcome, "run", r.Run, "source", r.Channel, "destination", target, "requester", r.User}, more...)...)
}

var reference = regexp.MustCompile(`^\s*<?#?(C[A-Z0-9]{2,})(?:\|[^>]*)?>?\s*$`)

func (p poster) ask(ctx context.Context, r tool.Request, in input) (*tool.Question, error) {
	target := ""
	if m := reference.FindStringSubmatch(in.Channel); m != nil {
		target = m[1]
	}
	c, err := p.prepare(ctx, r, target, in.Text)
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if err != nil {
		why := refusal(err)
		p.note(r, "refused", target, "reason", why.code)
		return nil, why
	}
	frozen, err := json.Marshal(c)
	if err != nil {
		return nil, err
	}
	p.note(r, "prepared", target)
	return &tool.Question{Approval: true, Frozen: frozen, Choices: []string{post, cancel}, Text: strings.Join([]string{
		"**Post this as a new message in <#" + target + ">?** Everyone who can see that public channel can read it.",
		render.Verbatim(c.Body + "\n\n" + c.Origin),
		"Requested by <@" + r.User + ">. Source thread: " + c.Link,
		"Press **" + post + "** to post it once, or **" + cancel + "**.",
	}, "\n")}, nil
}

var plainLink = regexp.MustCompile(`^https://[^<>|\s]+$`)

func (p poster) prepare(ctx context.Context, r tool.Request, target, text string) (card, error) {
	if target == "" {
		return card{}, refused{notInThread}
	}
	slack, err := p.guard.Slack(ctx, r.Team)
	if err != nil {
		return card{}, err
	}
	messages, _, err := slack.Replies(ctx, r.Channel, r.Thread, "", "", threadPages)
	if err != nil {
		return card{}, err
	}
	if !slices.ContainsFunc(messages, func(m slackapi.Message) bool { return names(m, target) }) {
		return card{}, refused{notInThread}
	}
	if err := p.guard.Across(ctx, r.Subject, target); err != nil {
		return card{}, err
	}
	c := card{Target: target, Body: redact.Text(silent(text))}
	if c.Body == "" {
		return card{}, refused{empty}
	}
	if c.Link, err = slack.Permalink(ctx, r.Channel, r.Thread); err != nil || !plainLink.MatchString(c.Link) {
		return card{}, refused{noLink}
	}
	c.Origin = fmt.Sprintf("Shared at the request of <@%s> from <%s|a thread> in <#%s>", r.User, c.Link, r.Channel)
	if whole := c.Body + "\n\n" + c.Origin; render.Head(whole, mostText) != whole {
		return card{}, refused{tooLong}
	}
	return c, nil
}

func names(m slackapi.Message, channel string) bool {
	if m.Deleted() {
		return false
	}
	text := m.Text + "\n" + string(m.Blocks) + "\n" + string(m.Attachments)
	return regexp.MustCompile(`<#` + channel + `(?:\|[^>]*)?>|"channel_id":\s*"` + channel + `"`).MatchString(text)
}

var (
	person    = regexp.MustCompile(`<@([UW][A-Z0-9]+)(?:\|([^<>]*))?>`)
	group     = regexp.MustCompile(`(?i)<!\s*subteam(?:[\s^\\][^<>|]*)?(?:\|([^<>]*))?>`)
	everybody = regexp.MustCompile(`(?i)<!\s*(?:here|channel|everyone|group)(?:[\s|^\\][^<>]*)?>`)
	at        = regexp.MustCompile(`(?i)(^|[^\w@])@+(here|channel|everyone)\b`)
	asShown   = strings.NewReplacer("\r\n", "\n", "\x00", "\uFFFD")
)

func silent(text string) string {
	text = asShown.Replace(text)
	for {
		next := person.ReplaceAllStringFunc(text, func(token string) string {
			m := person.FindStringSubmatch(token)
			return cmp.Or(label(m[2]), m[1])
		})
		next = group.ReplaceAllStringFunc(next, func(token string) string { return label(group.FindStringSubmatch(token)[1]) })
		next = at.ReplaceAllString(everybody.ReplaceAllString(next, ""), "$1$2")
		if next == text {
			return strings.TrimSpace(text)
		}
		text = next
	}
}

func label(text string) string { return strings.TrimPrefix(strings.TrimSpace(text), "@") }

func (p poster) post(ctx context.Context, r tool.Request, _ input) (tool.Result, error) {
	var c card
	if err := json.Unmarshal(r.Frozen, &c); err != nil || r.Answer == nil {
		return tool.Result{}, tool.NotDone("there is no card to this call")
	}
	if !r.Answer.Pressed || r.Answer.By != r.User || r.Answer.Text != post {
		p.note(r, "declined", c.Target)
		return tool.Result{Text: "Nothing was posted: only the requester's " + post + " button posts it. The answer (untrusted text): " + render.Head(r.Answer.Text, mostOfAnswer)}, nil
	}
	ts, err := p.guard.PostAcross(ctx, r.Subject, c.Target, access.Message{
		Text:     c.Body,
		Blocks:   []any{render.Section(render.Mrkdwn(c.Body)), render.Context(c.Origin)},
		Metadata: &slackapi.Metadata{EventType: "lumi_cross_post", EventPayload: json.RawMessage(`{"run_id":"` + r.Run + `"}`)},
	})
	if access.NothingPosted(err) {
		why := refusal(err)
		if code := slacktransport.Code(err); access.PostRefused(err) {
			why = refused{slackSays(code)}
		}
		p.note(r, "failed", c.Target, "reason", why.code)
		return tool.Result{Text: "Nothing was posted. " + why.Error(), Error: true}, nil
	}
	if err == nil && ts == "" {
		err = errors.New("slack did not say which message it posted")
	}
	if err != nil {
		p.note(r, "uncertain", c.Target)
		return tool.Result{}, err
	}
	p.note(r, "sent", c.Target, "ts", ts)
	return tool.JSON(p.told(ctx, r, c, ts))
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

type sent struct {
	Posted  bool   `json:"posted"`
	Channel string `json:"channel"`
	Link    string `json:"link,omitempty"`
	Tell    string `json:"tell"`
}

func (p poster) told(ctx context.Context, r tool.Request, c card, ts string) sent {
	out := sent{Posted: true, Channel: "<#" + c.Target + ">"}
	out.Tell = "Tell the requester it was posted in " + out.Channel
	ctx, cancel := context.WithTimeout(ctx, linkTime)
	defer cancel()
	if slack, err := p.guard.Slack(ctx, r.Team); err == nil {
		if link, err := slack.Permalink(ctx, c.Target, ts); err == nil && link != "" {
			out.Link = link
			out.Tell += " and give the link " + link
		}
	}
	out.Tell += "."
	return out
}
