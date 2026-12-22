package trigger

import (
	"context"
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
	apply           = "Apply"
	cancel          = "Cancel"
	mostInAsk       = 2500
	mostOfAnswer    = 500
	newInstructions = "New instructions, which it then follows as you:\n"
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
	question func(c change, now settings.Trigger) (string, error)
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
	return tool.Asking(tool.Spec{Name: name, Description: description, Writes: true, Public: true, Always: true, Input: schema.Object(fields...)}, m.ask, m.run)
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
			return nil, refused("No " + m.kind + " with ID " + c.ID + " in this channel.")
		}
		now = all[i]
	}
	text, err := m.question(c, now)
	if err != nil {
		return nil, err
	}
	if c.Action == "add" || c.Action == "edit" {
		if _, err := now.Edited(member(r.Subject), c.edit(), m.settings.Now()); err != nil {
			return nil, err
		}
	}
	return &tool.Question{Text: text, Choices: []string{apply, cancel}}, nil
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
		return m.settings.AddTrigger(ctx, by, s.Team, s.Channel, m.kind, c.edit())
	case "edit":
		return m.settings.EditTrigger(ctx, by, s.Team, s.Channel, c.ID, c.edit())
	case "switch":
		return m.settings.SwitchTrigger(ctx, by, s.Team, s.Channel, c.ID, *c.Enabled)
	}
	return m.settings.DeleteTrigger(ctx, by, s.Team, s.Channel, c.ID)
}

func refused(why string) error { return &settings.Invalid{Text: why} }

func member(s access.Subject) settings.Editor { return settings.SlackMember(s.Team, s.User) }

func shownWhole(text string) string {
	return "```\n" + strings.ReplaceAll(strings.TrimSpace(text), "```", "'''") + "\n```"
}

func (s *Scheduler) Schedules() tool.Tool {
	oneLine := `^[^\r\n` + "`" + `]*$`
	return manager{settings.Schedule, s.Settings, askSchedule}.tool("channel_schedules",
		"List, add, change, switch on or off, or delete this channel's schedules when the requester asks for something the channel should get at fixed times from now on (\"every weekday at 9 post the open alerts here\", \"each Monday list the MRs waiting for review\"). Each run is read-only, follows the schedule's instructions, runs as the member who added it and posts a new message in the channel, or nothing when the instructions say so. Runs are at least an hour apart, and a channel has at most 10 schedules. For something later or repeated in this thread only (\"remind me in 2 hours\", \"check every 10 minutes until it is deployed\"), use schedule_followup instead. Call list first to find IDs. For add, write a short name, instructions that stand on their own (what to check and post, when to post nothing, whom to mention: only people or groups the requester named), `cron` and the requester's IANA `timezone`. Every change except list waits for the requester to press "+apply+"; you can't apply it yourself. After add, give the returned `nextRun` and say that the schedule can also be changed on the channel's page in the settings. \"Stop\" or \"pause\" means switch off; delete only when asked to delete.",
		schema.May("cron", schema.String("For add, and for edit: five cron fields, minute hour day month weekday, e.g. 0 9 * * 1-5").Between(0, settings.LongestCron).Like(oneLine)),
		schema.May("timezone", schema.String("For add, and for edit: the IANA zone the requester means, e.g. Europe/Berlin").Between(0, settings.LongestZone).Like(oneLine)))
}

func askSchedule(c change, now settings.Trigger) (string, error) {
	label, e := `"`+now.Name+`"`, c.edit()
	switch c.Action {
	case "add":
		if e.Name == nil || e.Instructions == nil || e.Cron == nil || e.Zone == nil {
			return "", refused("add needs a name, instructions, cron and timezone.")
		}
		return fmt.Sprintf("Add the schedule \"%s\" to this channel? It runs as you at `%s` (%s), follows these instructions and posts a new message here:\n%s\nPress **%s** to add it.", c.Name, c.Cron, c.Timezone, shownWhole(c.Instructions), apply), nil
	case "edit":
		if e == (settings.TriggerEdit{}) {
			return "", refused("edit needs a new name, instructions, cron or timezone.")
		}
		lines := []string{"Change the schedule " + label + "?"}
		if e.Name != nil {
			lines = append(lines, `New name: "`+c.Name+`"`)
		}
		if e.Cron != nil || e.Zone != nil {
			times, zone := now.Cron, now.Zone
			if e.Cron != nil {
				times = strings.TrimSpace(c.Cron)
			}
			if e.Zone != nil {
				zone = strings.TrimSpace(c.Timezone)
			}
			lines = append(lines, fmt.Sprintf("New times: `%s` (%s)", times, zone))
		}
		if e.Instructions != nil {
			lines = append(lines, newInstructions+shownWhole(c.Instructions))
		}
		return strings.Join(append(lines, "Press **"+apply+"** to save it."), "\n"), nil
	case "switch":
		if c.Enabled == nil {
			return "", refused("switch needs enabled.")
		}
		if *c.Enabled {
			return "Switch the schedule " + label + " on? It runs again from its next time. Press **" + apply + "** to switch it on.", nil
		}
		return "Switch the schedule " + label + " off? It stops running until it is switched on again. Press **" + apply + "** to switch it off.", nil
	}
	return "Delete the schedule " + label + "? It stops running for good. Press **" + apply + "** to delete it.", nil
}
