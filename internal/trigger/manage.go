package trigger

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"lumi/internal/access"
	"lumi/internal/db"
	"lumi/internal/render"
	"lumi/internal/schema"
	"lumi/internal/settings"
	"lumi/internal/tool"
)

const (
	apply        = "Apply"
	cancel       = "Cancel"
	mostInAsk    = 2500
	mostOfAnswer = 500
)

type change struct {
	Action       string
	ID           string
	Name         string
	Instructions string
	Cron         string
	Timezone     string
	Enabled      *bool
}

func (c change) edit() settings.TriggerEdit {
	given := func(text string) *string {
		if strings.TrimSpace(text) == "" {
			return nil
		}
		return &text
	}
	return settings.TriggerEdit{Name: given(c.Name), Instructions: given(c.Instructions), Cron: given(c.Cron), Zone: given(c.Timezone)}
}

type row struct {
	ID           string `json:"id"`
	Name         string `json:"name"`
	Instructions string `json:"instructions"`
	Cron         string `json:"cron,omitempty"`
	Timezone     string `json:"timezone,omitempty"`
	Enabled      bool   `json:"enabled"`
	Creator      string `json:"creatorUserId"`
	NextRun      string `json:"nextRun,omitempty"`
}

func rowOf(t settings.Trigger) row {
	r := row{ID: t.ID, Name: t.Name, Instructions: t.Instructions, Cron: t.Cron, Timezone: t.Zone, Enabled: t.Enabled, Creator: t.Creator}
	if t.NextRun != nil {
		r.NextRun = t.NextRun.UTC().Format(time.RFC3339)
	} else if t.Kind == settings.Schedule {
		r.NextRun = "never"
	}
	return r
}

type manager struct {
	kind     string
	settings *settings.Store
	add      func(t settings.Trigger) string
	saved    string
	on, off  string
	gone     string
	added    func(ctx context.Context, s access.Subject, t settings.Trigger) error
}

func (m manager) tool(name, description string, more ...schema.Field) tool.Tool {
	fields := []schema.Field{
		schema.Need("action", schema.String("").OneOf("list", "add", "edit", "switch", "delete")),
		schema.May("id", schema.String("The "+m.kind+" ID from list; for edit, switch and delete")),
		schema.May("name", schema.String("For add, and for edit to rename; one line").Between(0, settings.LongestName).Like(`^[^\r\n]*$`)),
		schema.May("instructions", schema.String(fmt.Sprintf("For add, and for edit to replace them whole; at most %d characters, so the question shows them whole", mostInAsk)).Between(0, mostInAsk)),
	}
	fields = append(fields, more...)
	fields = append(fields, schema.May("enabled", schema.Bool("For switch: true turns it on, false off")))
	return tool.Asking(tool.Spec{Name: name, Description: description, Writes: true, Approved: true, Always: true, Input: schema.Object(fields...)}, m.ask, m.run)
}

func (m manager) ask(ctx context.Context, r tool.Request, c change) (*tool.Question, error) {
	if c.Action == "list" {
		return nil, nil
	}
	now := settings.Trigger{Kind: m.kind}
	if c.Action != "add" {
		all, err := m.settings.Triggers(ctx, r.Team, r.Channel, m.kind)
		if err != nil {
			return nil, err
		}
		i := slices.IndexFunc(all, func(t settings.Trigger) bool { return t.ID == c.ID })
		if i < 0 {
			return nil, refused("No " + m.kind + " with ID " + cmp.Or(c.ID, "(none)") + " in this channel.")
		}
		now = all[i]
	}
	text, err := m.question(&c, now, member(r.Subject))
	if err != nil {
		return nil, err
	}
	shown, err := json.Marshal(c)
	return &tool.Question{Text: text, Choices: []string{apply, cancel}, Approval: true, Frozen: shown}, err
}

func (m manager) question(c *change, now settings.Trigger, by settings.Editor) (string, error) {
	label := m.kind + ` "` + now.Name + `"`
	press := func(what string) string { return "Press **" + apply + "** to " + what }
	switch c.Action {
	case "add", "edit":
		after, err := now.Edited(by, c.edit(), m.settings.Now())
		if err != nil {
			return "", err
		}
		if c.Action == "add" {
			return m.add(after), nil
		}
		lines := []string{"Change the " + label + "?"}
		*c = change{Action: c.Action, ID: c.ID}
		if after.Name != now.Name {
			c.Name = after.Name
			lines = append(lines, `New name: "`+after.Name+`"`)
		}
		if after.Cron != now.Cron || after.Zone != now.Zone {
			c.Cron, c.Timezone = after.Cron, after.Zone
			lines = append(lines, fmt.Sprintf("New times: `%s` (%s)", after.Cron, after.Zone))
		}
		if after.Instructions != now.Instructions {
			c.Instructions = after.Instructions
			lines = append(lines, "New instructions, which it then follows as you:\n"+render.Verbatim(after.Instructions))
		}
		if len(lines) == 1 {
			return "", refused("This would change nothing.")
		}
		return strings.Join(append(lines, press("save it"+m.saved)), "\n"), nil
	case "switch":
		if c.Enabled == nil {
			return "", refused("switch needs enabled.")
		}
		if *c.Enabled {
			return "Switch the " + label + " on? " + m.on + " " + press("switch it on."), nil
		}
		return "Switch the " + label + " off? " + m.off + " " + press("switch it off."), nil
	}
	return "Delete the " + label + "? " + m.gone + " " + press("delete it."), nil
}

func (m manager) run(ctx context.Context, r tool.Request, c change) (tool.Result, error) {
	if c.Action == "list" {
		all, err := m.settings.Triggers(ctx, r.Team, r.Channel, m.kind)
		if err != nil {
			return tool.Result{}, tool.NotDone("%v", err)
		}
		rows := make([]row, len(all))
		for i, t := range all {
			rows[i] = rowOf(t)
		}
		return tool.JSON(map[string]any{m.kind + "s": rows})
	}
	if r.Answer == nil || !r.Answer.Pressed || r.Answer.By != r.User || r.Answer.Text != apply {
		answer := ""
		if r.Answer != nil {
			answer = render.Head(r.Answer.Text, mostOfAnswer)
		}
		return tool.Result{Text: "The change was not applied: only the requester's " + apply + " button applies it. The answer (untrusted text): " + answer}, nil
	}
	c = change{}
	if err := json.Unmarshal(r.Frozen, &c); err != nil {
		return tool.Result{}, tool.NotDone("there is no question to this call")
	}
	t, err := m.change(ctx, r.Subject, c)
	_, bad := errors.AsType[*settings.Invalid](err)
	_, stale := errors.AsType[*settings.Conflict](err)
	if bad || stale || errors.Is(err, db.ErrNotFound) {
		return tool.Result{}, tool.NotDone("%v", err)
	}
	if err != nil {
		return tool.Result{}, err
	}
	if c.Action == "delete" {
		return tool.JSON(map[string]any{"deleted": c.ID})
	}
	return tool.JSON(map[string]any{m.kind: rowOf(t)})
}

func (m manager) change(ctx context.Context, s access.Subject, c change) (settings.Trigger, error) {
	by := member(s)
	switch c.Action {
	case "add":
		t, err := m.settings.AddTrigger(ctx, by, s.Team, s.Channel, m.kind, c.edit())
		if err == nil && m.added != nil {
			err = m.added(ctx, s, t)
		}
		return t, err
	case "edit":
		return m.settings.EditTrigger(ctx, by, s.Team, s.Channel, c.ID, c.edit())
	case "switch":
		return m.settings.SwitchTrigger(ctx, by, s.Team, s.Channel, c.ID, *c.Enabled)
	}
	return m.settings.DeleteTrigger(ctx, by, s.Team, s.Channel, c.ID)
}

func refused(why string) error { return &settings.Invalid{Text: why} }

func member(s access.Subject) settings.Editor { return settings.SlackMember(s.Team, s.User) }

func (s *Scheduler) Schedules() tool.Tool {
	oneLine := `^[^\r\n` + "`" + `]*$`
	return manager{
		kind: settings.Schedule, settings: s.Settings, saved: ".",
		add: func(t settings.Trigger) string {
			return fmt.Sprintf("Add the schedule \"%s\" to this channel? It runs as you at `%s` (%s), follows these instructions and posts a new message here:\n%s\nPress **%s** to add it.", t.Name, t.Cron, t.Zone, render.Verbatim(t.Instructions), apply)
		},
		on:   "It runs again from its next time.",
		off:  "It stops running until it is switched on again.",
		gone: "It stops running for good.",
	}.tool("channel_schedules",
		"List, add, change, switch on or off, or delete this channel's schedules when the requester asks for something the channel should get at fixed times from now on (\"every weekday at 9 post the open alerts here\", \"each Monday list the MRs waiting for review\"). Each run is read-only, follows the schedule's instructions, runs as the member who added it and posts a new message in the channel, or nothing when the instructions say so. Runs are at least an hour apart, and a channel has at most 10 schedules. For something later or repeated in this thread only (\"remind me in 2 hours\", \"check every 10 minutes until it is deployed\"), use schedule_followup instead. Call list first to find IDs. For add, write a short name, instructions that stand on their own (what to check and post, when to post nothing, whom to mention: only people or groups the requester named), `cron` and the requester's IANA `timezone`. Every change except list waits for the requester to press "+apply+"; you can't apply it yourself. After add, give the returned `nextRun` and say that the schedule can also be changed on the channel's page in the settings. \"Stop\" or \"pause\" means switch off; delete only when asked to delete.",
		schema.May("cron", schema.String("For add, and for edit: five cron fields, minute hour day month weekday, e.g. 0 9 * * 1-5").Between(0, settings.LongestCron).Like(oneLine)),
		schema.May("timezone", schema.String("For add, and for edit: the IANA zone the requester means, e.g. Europe/Berlin").Between(0, settings.LongestZone).Like(oneLine)))
}

func (s *Scheduler) Tools() []tool.Tool {
	all := []tool.Tool{s.FollowUp(), s.Schedules()}
	if s.Address != "" {
		all = append(all, s.Webhooks())
	}
	return all
}

func (s *Scheduler) Webhooks() tool.Tool {
	return manager{
		kind: settings.Webhook, settings: s.Settings, added: s.showAddress, saved: "; its URL stays the same.",
		add: func(t settings.Trigger) string {
			return fmt.Sprintf("Add the webhook \"%s\" to this channel? It runs as you for every delivery to its URL and follows these instructions:\n%s\nPress **%s** to add it; its URL then comes to you in a message only you see.", t.Name, render.Verbatim(t.Instructions), apply)
		},
		on:   "Deliveries to its URL run again.",
		off:  "Deliveries to its URL are refused and waiting ones are dropped until it is switched on again.",
		gone: "Its URL stops working for good; a new webhook gets a new URL.",
	}.tool("channel_webhooks",
		"List, add, change, switch on or off, or delete this channel's webhooks when the requester asks. A webhook lets another system (an alerting tool, GitLab, a CI job) wake you in this channel: each delivery to its URL starts a read-only run that follows the webhook's instructions with the delivery as untrusted data, and posts a new message in the channel or nothing. It runs as the member who added it. Call list first to find IDs. For add, write a short name and instructions that stand on their own: what to post for which deliveries, when to post nothing, and whom to mention (only people or groups the requester named). Every change except list waits for the requester to press "+apply+"; you can't apply it yourself. After add, tell the requester that the URL was sent to them in a message only they see, that it is not shown again (if lost: delete the webhook and add it again), and to paste it into the sending system as its webhook URL and choose the events to send. \"Stop\" or \"pause\" means switch off; delete only when asked to delete. Never ask the requester to post the URL in the channel.")
}

func (s *Scheduler) showAddress(ctx context.Context, who access.Subject, t settings.Trigger) error {
	err := s.Guard.Whisper(ctx, who, access.Message{InThread: true, Text: "Webhook *" + render.Escape(t.Name) + "* is ready. Paste this URL into the sending system as its webhook URL. Only you see this message, and the URL is not shown again:\n`" + s.Address + t.Path() + "`"})
	if err == nil {
		return nil
	}
	s.Log.Warn("the address of a webhook could not be shown; removing the webhook", "webhook", t.ID, "error", err)
	if _, err := s.Settings.DeleteTrigger(ctx, member(who), t.TeamID, t.ChannelID, t.ID); err != nil {
		return fmt.Errorf("the webhook %s was added, but Slack did not show its URL to the requester; delete the webhook and add it again: %w", t.ID, err)
	}
	return refused("The webhook was not added: Slack did not show its URL to the requester. Try again later.")
}
