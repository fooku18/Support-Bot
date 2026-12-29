package llm

import (
	"cmp"
	"errors"
	"fmt"
	"math"
	"slices"
	"strings"
)

var ErrTooLong = errors.New("the request does not fit the context budget of the model")

const (
	startLeftOut  = "[Context note: the start of this conversation is not shown. Earlier messages may contain details the user already gave.]"
	middleLeftOut = "[Context note: earlier messages of this conversation were left out here to fit the context budget. They may contain details the user already gave. If something you need is missing, say so or ask.]"
	resultLeftOut = "[Tool result left out to fit the context budget (about %d tokens). Call the tool again if you need it.]"
	newestLeftOut = "[Tool result left out: about %d tokens did not fit the context budget with the rest of this step. Read less at once, for example a line range or one file per step.]"
	fileLeftOut   = "[Older file left out to fit the request: %s. Ask for it again if you need it.]"
	resultUnknown = "The result of this call is unknown: the request was interrupted. If the call changes something, check whether it took effect before you repeat it."
)

const (
	bytesPerToken = 3
	perMessage    = 4
	perImage      = 1_600
	perPDF        = 3_000
	smallResult   = 100
	MostFiles     = 20
	MostFileBytes = 20_000_000
)

func prepare(m Model, r Request, neutral bool) (Request, bool, error) {
	if !m.WebSearch {
		r.Searches = 0
	}
	if r.Searches == 0 {
		r.Messages = withRecords(r.Messages)
	}
	messages, own := readable(m, r, neutral)
	limit := m.ContextTokens
	for _, s := range r.System {
		limit -= len(s) / bytesPerToken
	}
	if err := limitFiles(messages); err != nil {
		return r, own, err
	}
	messages, err := shorten(messages, limit)
	r.Messages = answered(messages)
	return r, own, err
}

func readable(m Model, r Request, neutral bool) ([]Message, bool) {
	own := false
	out := make([]Message, 0, len(r.Messages))
	outdated := func(b Block) bool { return r.Searches > 0 && b.Kind == Call && b.Name == "web_search" }
	for _, msg := range r.Messages {
		searched := slices.ContainsFunc(msg.Blocks, outdated)
		blocks := make([]Block, 0, len(msg.Blocks))
		for _, b := range msg.Blocks {
			if neutral || searched || b.Route != m.Route {
				b.Native = nil
			}
			switch {
			case b.Native != nil:
				own = true
			case outdated(b) || b.Kind == Reasoning || b.Kind == Search || b.Kind == Native || (b.Kind == Text && strings.TrimSpace(b.Text) == ""):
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
				result = Block{Kind: Result, ID: call.ID, Name: call.Name, Text: cmp.Or(call.Text, resultUnknown), Error: call.Text == "" || call.Error}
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

func limitFiles(messages []Message) error {
	files, bytes := 0, 0
	each := func(required bool, over func(b *Block) error) error {
		for i := len(messages) - 1; i >= 0; i-- {
			m := messages[i]
			shown := slices.ContainsFunc(m.Blocks, func(b Block) bool { return b.Kind == Result })
			if required != (m.Run == messages[len(messages)-1].Run && !shown) {
				continue
			}
			for j, b := range slices.Backward(m.Blocks) {
				if (b.Kind != Image && b.Kind != Document) || strings.HasPrefix(b.MIME, "text/") {
					continue
				}
				if files, bytes = files+1, bytes+len(b.Data); files <= MostFiles && bytes <= MostFileBytes {
					continue
				}
				if err := over(&m.Blocks[j]); err != nil {
					return err
				}
			}
		}
		return nil
	}
	if err := each(true, func(*Block) error { return ErrTooLong }); err != nil {
		return err
	}
	return each(false, func(b *Block) error {
		*b = Block{Kind: Text, Text: fmt.Sprintf(fileLeftOut, cmp.Or(b.Name, "a file"))}
		return nil
	})
}

func receipt(b Block, note string) (Block, int) {
	n := size(b)
	if b.Kind != Result || n <= smallResult {
		return b, 0
	}
	short := b
	short.Text, short.Tokens = fmt.Sprintf(note, n), 0
	return short, max(0, n-size(short))
}

func shorten(messages []Message, limit int) ([]Message, error) {
	if weigh(messages) <= limit || len(messages) == 0 {
		return messages, nil
	}
	run := messages[len(messages)-1].Run
	current := slices.IndexFunc(messages, func(m Message) bool { return m.Run == run })
	newest := len(messages)
	for i := current; i < len(messages); i++ {
		if messages[i].Role == Assistant {
			newest = i
		}
	}
	steps, _ := withoutSteps(messages[current:], newest-current, math.MaxInt)
	if !shrinkNewest(steps, limit) {
		return nil, ErrTooLong
	}
	over := weigh(messages) - limit
	if over <= 0 {
		return messages, nil
	}
	over += 2 * weigh([]Message{leftOut("", middleLeftOut)})
	third := max(limit/3, 1)
	goal := (over + third - 1) / third * third
	freed := shrink(messages[:current], goal)
	cut := min(1, current)
	for cut < current && freed < goal {
		end := cut
		for end < current && messages[end].Run == messages[cut].Run {
			end++
		}
		freed += weigh(messages[cut:end])
		cut = end
	}
	if freed+spare(messages[current:newest]) >= over {
		steps = messages[current:]
		freed += shrink(messages[current:newest], goal-freed)
	} else {
		var n int
		steps, n = withoutSteps(messages[current:], newest-current, goal-freed)
		freed += n
	}
	head, note := messages[:min(1, current)], middleLeftOut
	if freed < over {
		head, note = nil, startLeftOut
	}
	if cut > len(head) {
		head = append(slices.Clone(head), leftOut(messages[cut-1].Run, note))
	}
	return slices.Concat(head, messages[cut:current], steps), nil
}

func shrinkNewest(messages []Message, limit int) bool {
	for weigh(messages) > limit {
		var largest *Block
		most := 0
		for i := len(messages) - 1; i >= 0 && messages[i].Role == User; i-- {
			for j, b := range messages[i].Blocks {
				if _, n := receipt(b, newestLeftOut); n > most {
					largest, most = &messages[i].Blocks[j], n
				}
			}
		}
		if largest == nil {
			return false
		}
		*largest, _ = receipt(*largest, newestLeftOut)
	}
	return true
}

func shrink(messages []Message, goal int) int {
	freed := 0
	for _, m := range messages {
		for j, b := range m.Blocks {
			if short, n := receipt(b, resultLeftOut); freed < goal && n > 0 {
				m.Blocks[j] = short
				freed += n
			}
		}
	}
	return freed
}

func spare(messages []Message) int {
	total := 0
	for _, m := range messages {
		for _, b := range m.Blocks {
			_, n := receipt(b, resultLeftOut)
			total += n
		}
	}
	return total
}

func leftOut(run, note string) Message {
	return Message{Role: User, Run: run, Blocks: []Block{{Kind: Text, Text: note}}}
}

func withoutSteps(messages []Message, newest, goal int) ([]Message, int) {
	out := make([]Message, 0, len(messages))
	freed := 0
	for i := 0; i < len(messages); i++ {
		end := i
		for end < newest && messages[end].Role == Assistant {
			end++
		}
		if end == i || end == newest || freed >= goal {
			out = append(out, messages[i])
			continue
		}
		if freed == 0 {
			out = append(out, leftOut(messages[i].Run, middleLeftOut))
		}
		given := messages[end]
		given.Blocks = slices.DeleteFunc(slices.Clone(given.Blocks), func(b Block) bool { return b.Kind == Result })
		freed += weigh(messages[i:end+1]) - weigh([]Message{given})
		out, i = append(out, given), end
	}
	return out, freed
}
