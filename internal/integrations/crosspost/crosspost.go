package crosspost

import (
	"cmp"
	"context"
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
	"lumi/internal/tool"
)

const (
	name         = "slack_cross_post"
	member       = "slack_member_channels"
	post         = "Post"
	cancel       = "Cancel"
	change       = "Change channels"
	mostChannels = 80
	oneByOne     = 20
	mostText     = 2000
	mostOfAnswer = 500
	mostOffered  = 3
	longestLabel = 75
	threadPages  = 10
	longest      = 10 * time.Minute
)

const (
	notInThread  = "channel_not_in_thread"
	inWords      = "channels_in_words"
	tooMany      = "too_many_channels"
	noLink       = "source_link_unavailable"
	empty        = "text_empty"
	tooLong      = "text_too_long"
	slackRefused = "slack_refused"
	rateLimited  = "rate_limited"
	noTime       = "no_time"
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
	access.ChannelNotListed:   "I am not a member of that channel, or it is not a public channel any more.",
	access.ListUnavailable:    "I could not read the complete list of my channels. Ask the requester to try again in a moment.",
	access.MissingScope:       "I am not a member of that channel, and this Slack app cannot post in channels it has not joined. A workspace admin can add the `chat:write.public` scope to the Slack app and reinstall it in the workspace, or someone can invite me to that channel.",
	notInThread:               "That channel is not named in this thread. Ask the requester to pick it with Slack’s #channel autocomplete in their message.",
	inWords:                   "Name every destination as a channel reference (<#C…>). Ask the requester to pick the channel with Slack’s #channel autocomplete.",
	noLink:                    "I could not get a link to this thread, so I cannot cross-post from it right now.",
	empty:                     "The summary is empty.",
	tooLong:                   "The summary is too long: the message may have at most 2,000 characters, the attribution line included. Shorten it and call the tool again.",
	slackRefused:              "Slack refused the post.",
	rateLimited:               "Slack’s rate limit, try again later.",
	noTime:                    "My time for this request ran out before I reached it.",
	tryAgain:                  "I could not check the channels right now. Ask the requester to try again in a moment.",
}

func because(code string) string { return cmp.Or(refusals[code], "The cross-post was refused.") }

type refused struct {
	code     string
	text     string
	channels []verdict
}

func (r refused) Error() string { return cmp.Or(r.text, because(r.code)) }

type verdict struct{ channel, code string }

func refusal(err error) refused {
	if known, ok := errors.AsType[refused](err); ok {
		return known
	}
	if denied, ok := errors.AsType[*access.Denied](err); ok {
		return refused{code: denied.Reason}
	}
	return refused{code: tryAgain}
}

func grouped(all []verdict) string {
	var codes []string
	channels := map[string][]string{}
	for _, v := range all {
		if channels[v.code] == nil {
			codes = append(codes, v.code)
		}
		channels[v.code] = append(channels[v.code], v.channel)
	}
	var lines []string
	for _, code := range codes {
		lines = append(lines, "- "+references(channels[code])+": "+because(code))
	}
	return strings.Join(lines, "\n")
}

func references(channels []string) string {
	all := make([]string, len(channels))
	for i, id := range channels {
		all[i] = "<#" + id + ">"
	}
	return strings.Join(all, ", ")
}

type Poster struct {
	Guard  *access.Guard
	Search func(ctx context.Context, r tool.Request, words string) (channels []string)
	Log    *slog.Logger
	Now    func() time.Time
	Sleep  func(ctx context.Context, d time.Duration)
}

func (p Poster) Tools() []tool.Tool { return []tool.Tool{p.sharing(), p.listing()} }

type input struct {
	Channels  []string
	Described bool
	Text      string
}

func (p Poster) sharing() tool.Tool {
	return tool.Asking(tool.Spec{
		Name:        name,
		Description: "Post a short, self-contained summary as a new message in one or more other public channels of this workspace, when the requester asks for it (for example to tell other teams about an issue found here). Pass all channels of the request in one call: they get the same text, with one card and one approval. Each destination is a channel reference (<#C…>) the requester picked with Slack's #channel autocomplete in their message or that appears elsewhere in this thread. When the request names one channel only in words, pass those words for it: the tool posts nothing and asks the requester which of the matching channels they mean, or returns that a reference is needed. The name of a team is such words too (\"tell the data science team\"), even when you named a channel for it earlier in this thread: pass the words, not your channel. A channel that only you named is a destination when the request refers to it (\"post it there\"). Never choose or guess a channel yourself, and never leave one out. The one exception is a request that describes a set of your own channels instead of naming them (\"all channels that are not alert channels and where you are a member\"): call " + member + " first, then pass every channel that matches the description, with described: true. Leave out a channel when in doubt whether it matches. Never mix described and named channels in one call. At most " + fmt.Sprint(mostChannels) + " channels: never shorten the selection to fit, pass all of them and the tool returns the number to tell the requester. Write the text for readers who did not see this thread, in Slack mrkdwn, at most about 1,800 characters; mentions of people or groups are posted as plain text and notify no one. An attribution line with the requester and a link to this thread is added. The requester sees the exact message and all channels on a card, can remove channels there and must press " + post + "; you can't post it yourself. When their reply to the card adds a channel or changes the text, call the tool again with all channels for a new card. Private channels, direct messages and channels shared with other organizations are refused.",
		Writes:      true,
		Stepwise:    true,
		Public:      true,
		Always:      true,
		ByPerson:    true,
		Longest:     longest,
		Unsure:      "Slack did not confirm whether the message was posted. It is never posted again on its own: tell the requester to check the channels of the card before asking again.",
		Input: schema.Object(
			schema.Need("channels", schema.List("Every destination: its channel reference from the thread, e.g. <#C0123456789>, or for one without a reference the words the requester used for its name", schema.String("").Between(0, 200))),
			schema.May("described", schema.Bool("true only when the request describes a set of channels; then every channel comes from "+member)),
			schema.Need("text", schema.String("The complete summary to post, standing on its own").Between(0, 4000)),
		),
	}, p.ask, p.post)
}

func (p Poster) note(r tool.Request, outcome, target string, more ...any) {
	p.Log.Info("cross-post", append([]any{"outcome", outcome, "run", r.Run, "source", r.Channel, "destination", target, "requester", r.User}, more...)...)
}

var reference = regexp.MustCompile(`^\s*<?#?(C[A-Z0-9]{8,})(?:\|[^>]*)?>?\s*$`)

func (in input) destinations() (targets, words []string) {
	add := func(all []string, one string) []string {
		if slices.Contains(all, one) {
			return all
		}
		return append(all, one)
	}
	for _, one := range in.Channels {
		if m := reference.FindStringSubmatch(one); m != nil {
			targets = add(targets, m[1])
		} else {
			words = add(words, strings.TrimPrefix(strings.TrimSpace(one), "#"))
		}
	}
	return targets, words
}

func (p Poster) ask(ctx context.Context, r tool.Request, in input) (*tool.Question, error) {
	targets, words := in.destinations()
	var q *tool.Question
	var err error
	switch asked := len(targets) + len(words); {
	case asked > mostChannels:
		err = in.tooMany(asked)
	case in.Described && len(words) > 0:
		err = refused{code: access.ChannelNotListed, text: "With described, pass every channel as its reference (<#C…>) from " + member + ". Nothing is prepared or posted."}
	case len(words) == 1:
		q, err = p.suggest(ctx, r, words[0], targets)
	case len(targets) == 0 || len(words) > 1:
		err = refused{code: inWords}
	default:
		q, err = p.prepare(ctx, r, targets, in)
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if err == nil {
		return q, nil
	}
	why, only := refusal(err), ""
	if len(targets) == 1 && len(words) == 0 && !in.Described {
		only = targets[0]
	}
	if len(why.channels) == 0 {
		p.note(r, "refused", only, "reason", why.code, "error", err)
	}
	for _, v := range why.channels {
		p.note(r, "refused", v.channel, "reason", v.code)
	}
	return nil, why
}

func (in input) tooMany(asked int) refused {
	verb, less := "names", "fewer channels"
	if in.Described {
		verb, less = "matches", "a narrower description"
	}
	return refused{code: tooMany, text: fmt.Sprintf("This request %s %d channels, and I can post to at most %d at once. Nothing is prepared or posted. Tell the requester both numbers and ask for %s, or for several requests, each with its own card. Never shorten the list yourself.", verb, asked, mostChannels, less)}
}

func (p Poster) suggest(ctx context.Context, r tool.Request, words string, named []string) (*tool.Question, error) {
	found, err := p.Guard.Crossing(r.Subject).Found(ctx, mostOffered, func() []string { return p.Search(ctx, r, words) })
	if err != nil {
		return nil, err
	}
	c := card{Named: named}
	for _, one := range found {
		label := render.Head("#"+one.Name, longestLabel)
		if !slices.ContainsFunc(c.Offered, func(other candidate) bool { return other.Label == label }) {
			c.Offered = append(c.Offered, candidate{"<#" + one.ID + ">", label})
		}
	}
	if len(c.Offered) == 0 {
		return nil, refused{code: notInThread}
	}
	p.note(r, "suggested", "")
	return c.which()
}

func (p Poster) prepare(ctx context.Context, r tool.Request, targets []string, in input) (*tool.Question, error) {
	c := card{Channels: targets, Several: in.Described || len(targets) > 1, Described: in.Described}
	slack, err := p.Guard.Slack(ctx, r.Team)
	if err != nil {
		return nil, err
	}
	if !c.Described {
		messages, _, err := slack.Replies(ctx, r.Channel, r.Thread, "", "", threadPages)
		if err != nil {
			return nil, err
		}
		inThread := channelsIn(messages)
		if err := c.refuse(targets, func(id string) string {
			if inThread[id] {
				return ""
			}
			return notInThread
		}); err != nil {
			return nil, err
		}
	}
	why, err := p.crossing(r, c).Refused(ctx, targets)
	if err != nil {
		return nil, err
	}
	c.Channels = slices.DeleteFunc(slices.Clone(targets), func(id string) bool { return why[id] != "" })
	if c.Described || len(c.Channels) == 0 {
		if err := c.refuse(targets, func(id string) string { return why[id] }); err != nil {
			return nil, err
		}
	}
	c.Chosen = c.Channels
	c.Body = redact.Text(silent(in.Text))
	if c.Body == "" {
		return nil, refused{code: empty}
	}
	if c.Link, err = slack.Permalink(ctx, r.Channel, r.Thread); err != nil || !plainLink.MatchString(c.Link) {
		return nil, refused{code: noLink}
	}
	c.Origin = fmt.Sprintf("Shared at the request of <@%s> from <%s|a thread> in <#%s>", r.User, c.Link, r.Channel)
	if whole := c.Body + "\n\n" + c.Origin; render.Head(whole, mostText) != whole {
		return nil, refused{code: tooLong}
	}
	var not []verdict
	for _, id := range targets {
		if why[id] != "" {
			not = append(not, verdict{id, why[id]})
			p.note(r, "refused", id, "reason", why[id])
		}
	}
	for _, id := range c.Channels {
		p.note(r, "prepared", id)
	}
	return c.question(r.User, not)
}

func (c card) refuse(targets []string, reason func(id string) string) error {
	var not []verdict
	for _, id := range targets {
		if code := reason(id); code != "" {
			not = append(not, verdict{id, code})
		}
	}
	switch {
	case len(not) == 0:
		return nil
	case c.Described:
		ids := make([]string, len(not))
		for i, v := range not {
			ids[i] = v.channel
		}
		return refused{code: access.ChannelNotListed, text: "Nothing is prepared or posted. These are not in the list of channels I can post to: " + strings.Join(ids, ", ") + ". Read " + member + " again and call " + name + " with matching channels from it. Do not mention these IDs to the requester."}
	case !c.Several:
		return refused{code: not[0].code}
	}
	return refused{code: not[0].code, channels: not, text: "Nothing is prepared or posted. Tell the requester the reason for every channel:\n" + grouped(not)}
}

func (p Poster) crossing(r tool.Request, c card) *access.Crossing {
	crossing := p.Guard.Crossing(r.Subject)
	crossing.Described, crossing.Listed = c.Described, c.Described || len(c.Channels) > oneByOne
	return crossing
}

var inMessage = regexp.MustCompile(`<#(C[A-Z0-9]{8,})(?:\|[^>]*)?>|"channel_id":\s*"(C[A-Z0-9]{8,})"`)

func channelsIn(messages []slackapi.Message) map[string]bool {
	all := map[string]bool{}
	for _, m := range messages {
		if m.Deleted() {
			continue
		}
		for _, found := range inMessage.FindAllStringSubmatch(m.Text+"\n"+string(m.Blocks)+"\n"+string(m.Attachments), -1) {
			all[found[1]+found[2]] = true
		}
	}
	return all
}

var plainLink = regexp.MustCompile(`^https://[^<>|\s]+$`)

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
