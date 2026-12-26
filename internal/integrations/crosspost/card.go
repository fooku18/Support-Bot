package crosspost

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"

	"lumi/internal/render"
	"lumi/internal/tool"
)

type card struct {
	Channels  []string    `json:"channels,omitempty"`
	Chosen    []string    `json:"chosen,omitempty"`
	Several   bool        `json:"several,omitempty"`
	Described bool        `json:"described,omitempty"`
	Body      string      `json:"body,omitempty"`
	Origin    string      `json:"origin,omitempty"`
	Link      string      `json:"link,omitempty"`
	Offered   []candidate `json:"offered,omitempty"`
	Named     []string    `json:"named,omitempty"`
}

type candidate struct {
	Channel string `json:"channel"`
	Label   string `json:"label"`
}

func (c card) question(requester string, not []verdict) (*tool.Question, error) {
	frozen, err := json.Marshal(c)
	if err != nil {
		return nil, err
	}
	q := &tool.Question{
		Choices: []string{post, cancel}, Press: post, About: strings.Join(c.Chosen, " "), Frozen: frozen,
		Otherwise: tool.Result{Text: "Nothing was posted: only the requester's " + post + " button posts it, and this card is closed. If the answer changes the channels or the text, call " + name + " again with all channels and the complete text, which shows a new card."},
	}
	message := []string{render.Verbatim(c.Body + "\n\n" + c.Origin), "Requested by <@" + requester + ">. Source thread: " + c.Link}
	if !c.Several {
		q.Text = strings.Join(slices.Concat([]string{"**Post this as a new message in " + references(c.Chosen) + "?** Everyone who can see that public channel can read it."},
			message, []string{"Press **" + post + "** to post it once, or **" + cancel + "**."}), "\n")
		return q, nil
	}
	lines := []string{heading(c.Chosen)}
	if c.Described {
		lines = append(lines, "Private and shared channels, this channel and the general channel are not included.")
	}
	if len(not) > 0 {
		lines = append(lines, "**Not possible in**", grouped(not))
	}
	last := "To add a channel or change the text, reply here."
	if len(c.Channels) > 1 {
		q.Change = change
		last = "To remove a channel, press **" + change + "**. To add one or change the text, reply here."
	}
	q.Text = strings.Join(append(append(lines, message...), last), "\n")
	return q, nil
}

func heading(channels []string) string {
	count, these := fmt.Sprint(len(channels), " channels"), "these public channels"
	if len(channels) == 1 {
		count, these = "1 channel", "that public channel"
	}
	return "**Post this as a new message in " + count + "?** " + references(channels) + ". Everyone who can see " + these + " can read it."
}

func Channels(q tool.Question) (all, chosen []string) {
	var c card
	if json.Unmarshal(q.Frozen, &c) != nil {
		return nil, nil
	}
	return c.Channels, c.Chosen
}

var ErrNothingChosen = errors.New("no channel of the card is chosen")

func Choose(q tool.Question, channels []string) (tool.Question, error) {
	var c card
	if err := json.Unmarshal(q.Frozen, &c); err != nil {
		return q, err
	}
	c.Chosen = slices.DeleteFunc(slices.Clone(c.Channels), func(id string) bool { return !slices.Contains(channels, id) })
	if len(c.Chosen) == 0 {
		return q, ErrNothingChosen
	}
	_, rest, _ := strings.Cut(q.Text, "\n")
	q.Text, q.About = heading(c.Chosen)+"\n"+rest, strings.Join(c.Chosen, " ")
	frozen, err := json.Marshal(c)
	q.Frozen = frozen
	return q, err
}

func (c card) which() (*tool.Question, error) {
	frozen, err := json.Marshal(c)
	var channels, labels []string
	for _, one := range c.Offered {
		channels, labels = append(channels, one.Channel), append(labels, one.Label)
	}
	return &tool.Question{Frozen: frozen, Choices: labels, Text: "**Which channel shall this go to?** " + strings.Join(channels, ", ") +
		"\nNothing is posted yet: you see the message first. If the right channel is missing, reply with it, picked with `#`."}, err
}

type choice struct {
	Candidates []candidate `json:"candidates"`
	Answer     string      `json:"answer"`
	AnsweredBy string      `json:"answeredBy,omitempty"`
	Tell       string      `json:"tell"`
}

func (c card) picked(r tool.Request) (tool.Result, error) {
	again := "the reference of the channel they chose"
	if len(c.Named) > 0 {
		again = "all channels: " + references(c.Named) + " and " + again
	}
	out := choice{Candidates: c.Offered, Answer: render.Head(r.Answer.Text, mostOfAnswer),
		Tell: "Nothing is posted yet. Call " + name + " again with " + again + ". If none is right, ask them to pick the channel with Slack’s #channel autocomplete."}
	if r.Answer.By != r.User {
		out.AnsweredBy = render.Person(r.Answer.By)
	}
	return tool.JSON(out)
}
