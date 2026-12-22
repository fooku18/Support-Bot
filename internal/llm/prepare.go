package llm

import (
	"errors"
	"fmt"
	"slices"
	"strings"
)

var ErrTooLong = errors.New("the request does not fit the context budget of the model")

const (
	startLeftOut  = "[Context note: the start of this conversation is not shown. Earlier messages may contain details the user already gave.]"
	middleLeftOut = "[Context note: earlier messages of this conversation were left out here to fit the context budget. They may contain details the user already gave. If something you need is missing, say so or ask.]"
	resultLeftOut = "[Tool result left out to fit the context budget (about %d tokens). Call the tool again if you need it.]"
	newestLeftOut = "[Tool result left out: about %d tokens did not fit the context budget with the rest of this step. Read less at once, for example a line range or one file per step.]"
	resultUnknown = "The result of this call is unknown: the request was interrupted. If the call changes something, check whether it took effect before you repeat it."
)

const (
	bytesPerToken = 3
	perMessage    = 4
	perImage      = 1_600
	perPDF        = 3_000
	smallResult   = 100
)

func prepare(m Model, r Request, neutral bool) (Request, bool, error) {
	if !m.WebSearch {
		r.Searches = 0
	}
	messages, own := readable(m, r, neutral)
	limit := m.ContextTokens
	for _, s := range r.System {
		limit -= len(s) / bytesPerToken
	}
	messages, err := shorten(messages, limit)
	r.Messages = answered(messages)
	return r, own, err
}

func readable(m Model, r Request, neutral bool) ([]Message, bool) {
	own := false
	out := make([]Message, 0, len(r.Messages))
	for _, msg := range r.Messages {
		searched := r.Searches == 0 && slices.ContainsFunc(msg.Blocks, func(b Block) bool { return b.Kind == Search })
		blocks := make([]Block, 0, len(msg.Blocks))
		for _, b := range msg.Blocks {
			if neutral || searched || b.Route != m.Route {
				b.Native = nil
			}
			switch {
			case b.Native != nil:
				own = true
			case b.Kind == Reasoning || b.Kind == Search || b.Kind == Native || (b.Kind == Text && strings.TrimSpace(b.Text) == ""):
				continue
			}
			blocks = append(blocks, b)
		}
		if len(blocks) > 0 {
			out = append(out, Message{Role: msg.Role, Blocks: blocks, Run: msg.Run})
		}
	}
	return out, own
}

func answered(messages []Message) []Message {
	out := make([]Message, 0, len(messages))
	var calls []Block
	run := ""
	for _, m := range append(messages, Message{}) {
		given := map[string]Block{}
		var results, others []Block
		for _, b := range m.Blocks {
			if b.Kind == Result {
				given[b.ID] = b
			} else {
				others = append(others, b)
			}
		}
		for _, call := range calls {
			result, ok := given[call.ID]
			if !ok {
				result = Block{Kind: Result, ID: call.ID, Name: call.Name, Text: resultUnknown, Error: true}
			}
			results = append(results, result)
		}
		if len(calls) > 0 && len(given) == 0 {
			out, results = append(out, Message{Role: User, Blocks: results, Run: run}), nil
		}
		if m.Blocks = append(results, others...); len(m.Blocks) > 0 {
			out = append(out, m)
		}
		calls, run = nil, m.Run
		for _, b := range others {
			if b.Kind == Call {
				calls = append(calls, b)
			}
		}
	}
	return out
}

func size(b Block) int {
	switch {
	case b.Tokens > 0:
		return b.Tokens
	case b.Kind == Image:
		return perImage
	case b.Kind == Document && !strings.HasPrefix(b.MIME, "text/"):
		return max(perPDF, len(b.Data)/20)
	case b.Kind == Reasoning || b.Kind == Search || b.Kind == Native:
		return len(b.Native) / 4
	}
	return (len(b.Text) + len(b.Name) + len(b.Input) + len(b.Data)) / bytesPerToken
}

func weigh(messages []Message) int {
	total := 0
	for _, m := range messages {
		total += perMessage
		for _, b := range m.Blocks {
			total += size(b)
		}
	}
	return total
}

func shorten(messages []Message, limit int) ([]Message, error) {
	over := weigh(messages) - limit
	if over <= 0 || len(messages) == 0 {
		return messages, nil
	}
	third := max(limit/3, 1)
	goal := (over + third - 1) / third * third
	freed := 0

	run := messages[len(messages)-1].Run
	current := slices.IndexFunc(messages, func(m Message) bool { return m.Run == run })
	newest := len(messages)
	for i := current; i < len(messages); i++ {
		if messages[i].Role == Assistant {
			newest = i
		}
	}
	shrink := func(from, to int) {
		for i := from; i < to; i++ {
			for j, b := range messages[i].Blocks {
				if n := size(b); freed < goal && b.Kind == Result && n > smallResult {
					messages[i].Blocks[j].Text, messages[i].Blocks[j].Tokens = fmt.Sprintf(resultLeftOut, n), 0
					freed += n - size(messages[i].Blocks[j])
				}
			}
		}
	}
	shrink(0, current)
	cut := min(1, current)
	for cut < current && freed < goal {
		end := cut
		for end < current && messages[end].Run == messages[cut].Run {
			end++
		}
		freed += weigh(messages[cut:end])
		cut = end
	}
	shrink(current, newest)
	note := middleLeftOut
	head := messages[:min(1, current)]
	if current > 0 && freed < over {
		freed += weigh(head)
		head, note = nil, startLeftOut
	}
	if cut > len(head) {
		between := Message{Role: User, Run: messages[cut-1].Run, Blocks: []Block{{Kind: Text, Text: note}}}
		freed -= weigh([]Message{between})
		messages = slices.Concat(head, []Message{between}, messages[cut:])
	}
	for freed < over {
		largest, most := (*Block)(nil), smallResult
		for i := len(messages) - 1; i >= 0 && messages[i].Role == User; i-- {
			for j := range messages[i].Blocks {
				if b := &messages[i].Blocks[j]; b.Kind == Result && size(*b) > most {
					largest, most = b, size(*b)
				}
			}
		}
		if largest == nil {
			return nil, ErrTooLong
		}
		largest.Text, largest.Tokens = fmt.Sprintf(newestLeftOut, most), 0
		freed += most - size(*largest)
	}
	return messages, nil
}
