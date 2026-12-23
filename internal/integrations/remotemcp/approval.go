package remotemcp

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"

	"lumi/internal/mcp"
	"lumi/internal/redact"
	"lumi/internal/render"
	"lumi/internal/rest"
	"lumi/internal/settings"
	"lumi/internal/tool"
)

const (
	run          = "Run"
	cancel       = "Cancel"
	mostOnCard   = 8_000
	mostBlocks   = 48
	mostFigures  = 12
	longFigure   = 300
	mostOfAnswer = 500
)

const (
	tooLong    = "The call was not run. The server wants this expensive call approved by the requester, but it does not fit on the approval card, which takes about 8,000 characters. Write a shorter query and call the tool again."
	withSecret = "The call was not run. The server wants this expensive call approved by the requester, but it holds something that looks like a credential, which no card may show. Write it without that and call the tool again."
	broadcast  = "<!"
)

type frozen struct {
	Connection string         `json:"connection"`
	Slug       string         `json:"slug"`
	Tool       string         `json:"tool"`
	Hash       string         `json:"hash"`
	Arguments  map[string]any `json:"arguments"`
}

func (m *remote) note(r tool.Request, f frozen, outcome string, more ...any) {
	m.log.Info("mcp approval", append([]any{"outcome", outcome, "run", r.Run, "call", r.Call, "server", f.Slug, "tool", f.Tool, "requester", r.User}, more...)...)
}

func (m *remote) ask(r tool.Request, s server, t settings.ServerTool, arguments, estimate map[string]any) (tool.Result, error) {
	f := frozen{s.ID, s.slug, t.Name, t.Hash, arguments}
	text := card(s.Label, f, estimate)
	switch {
	case render.Head(text, mostOnCard) != text || len(render.Show(text)[0].Blocks) > mostBlocks:
		m.note(r, f, "refused", "reason", "too_long")
		return tool.Result{Text: tooLong, Error: true}, nil
	case redact.Text(text) != text:
		m.note(r, f, "refused", "reason", "credential")
		return tool.Result{Text: withSecret, Error: true}, nil
	}
	m.note(r, f, "prepared")
	return tool.Result{Ask: &tool.Question{Text: text, Choices: []string{run, cancel}, Approval: true, Frozen: compact(f)}}, nil
}

type stopped struct{ code, why string }

func (s stopped) Error() string { return s.why }

func (m *remote) answered(ctx context.Context, all servers, r tool.Request) (tool.Result, error) {
	var f frozen
	kept, err := given(r.Frozen)
	if err != nil || json.Unmarshal(r.Frozen, &f) != nil {
		return tool.Result{}, errors.New("no call waits for this approval: nothing was run")
	}
	f.Arguments, _ = kept["arguments"].(map[string]any)
	if !r.Answer.Pressed || r.Answer.By != r.User || r.Answer.Text != run {
		m.note(r, f, "declined")
		return notRun("the requester did not press " + run + ". Only their own click on the button runs it. The answer (untrusted text): " + render.Head(r.Answer.Text, mostOfAnswer)), nil
	}
	return r.Once(ctx, tool.Spec{Name: "mcp_call", Longest: approval + usual, Unsure: unknownEnd}, func(ctx context.Context) (tool.Result, error) {
		got, err := m.approved(ctx, all, r, f)
		if no, ok := errors.AsType[stopped](err); ok {
			m.note(r, f, "failed", "reason", no.code)
			return notRun(no.why), nil
		}
		if err != nil {
			m.note(r, f, "uncertain")
			return got, err
		}
		m.note(r, f, "completed")
		return got, nil
	})
}

func (m *remote) approved(ctx context.Context, all servers, r tool.Request, f frozen) (tool.Result, error) {
	i := slices.IndexFunc(all, func(s server) bool { return s.ID == f.Connection })
	if i < 0 {
		return tool.Result{}, stopped{"server_unassigned", "the MCP server is no longer available in this channel."}
	}
	s := all[i]
	t, _ := s.Tool(f.Tool)
	if s.Auto || !s.Offers(t) || !t.Confirms || t.Hash != f.Hash {
		return tool.Result{}, stopped{"server_changed", "the server's connection, permissions or tools changed after the card was shown. The requester can ask again."}
	}
	f.Arguments[reserved] = true
	got, err := m.send(ctx, s, t, r.Channel, f.Arguments, approval, s.mcp.CallOnce)
	if limit, reached := errors.AsType[*settings.LimitReached](err); reached {
		return tool.Result{}, stopped{"limit", limit.Error() + "."}
	}
	if mcp.Unsent(err) || slices.Contains(beforeTheTool, rest.Status(err)) {
		return tool.Result{}, stopped{"refused", err.Error()}
	}
	if refused, ok := errors.AsType[*mcp.Error](err); ok {
		return tool.Result{Text: refused.Error(), Error: true}, nil
	}
	if err == nil && wanted(got, t) != nil {
		return tool.Result{}, stopped{"confirmation_required", "the server asked for a confirmation again."}
	}
	return tool.Result{Text: got.Text, Error: got.Error}, err
}

var beforeTheTool = []int{http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound, http.StatusRequestEntityTooLarge, http.StatusTooManyRequests}

func notRun(why string) tool.Result {
	return tool.Result{Text: "The call was not run: " + why, Error: true}
}

var (
	plainName = regexp.MustCompile(`^[\w.-]+$`)
	inBytes   = regexp.MustCompile(`(?i)bytes$`)
)

func hidden(r rune) bool {
	return r != '\n' && r != '\t' && !unicode.IsPrint(r) || r == utf8.RuneError || unicode.Is(unseen, r)
}

func unclear(text string) bool {
	return strings.ContainsFunc(text, hidden) || strings.Contains(text, broadcast)
}

var unseen = &unicode.RangeTable{
	R16: []unicode.Range16{{0x034F, 0x034F, 1}, {0x115F, 0x1160, 1}, {0x17B4, 0x17B5, 1}, {0x180B, 0x180F, 1}, {0x2800, 0x2800, 1}, {0x3164, 0x3164, 1}, {0xFE00, 0xFE0F, 1}, {0xFFA0, 0xFFA0, 1}},
	R32: []unicode.Range32{{0xE0000, 0xE0FFF, 1}},
}

func visible(v any, indent string) string {
	var laid bytes.Buffer
	if raw := compact(v); indent == "" || json.Indent(&laid, raw, "", indent) != nil {
		laid.Write(raw)
	}
	var out strings.Builder
	for _, r := range laid.String() {
		if !hidden(r) {
			out.WriteRune(r)
			continue
		}
		for _, unit := range utf16.Encode([]rune{r}) {
			fmt.Fprintf(&out, `\u%04x`, unit)
		}
	}
	return strings.ReplaceAll(out.String(), broadcast, `\u003c!`)
}

func card(label string, f frozen, estimate map[string]any) string {
	lines := []string{
		"**Run this call? The server says that it is expensive, and has not run it yet.**",
		render.Verbatim("Server: " + label + " (" + f.Slug + ")\nTool: " + f.Tool),
		"The server's answer. Its figures are an estimate, not the final cost:",
		render.Verbatim(figures(estimate)),
	}
	others := map[string]any{}
	for _, name := range slices.Sorted(maps.Keys(f.Arguments)) {
		if text, ok := f.Arguments[name].(string); ok && plainName.MatchString(name) && strings.TrimSpace(text) != "" && !unclear(text) {
			lines = append(lines, "Argument `"+name+"`, as text:", render.Verbatim(text))
		} else {
			others[name] = f.Arguments[name]
		}
	}
	if len(others) > 0 || len(f.Arguments) == 0 {
		title := "Arguments, as JSON:"
		if len(others) < len(f.Arguments) {
			title = "All other arguments, as JSON:"
		}
		lines = append(lines, title, render.Verbatim(visible(others, "  ")))
	}
	return strings.Join(append(lines, "Press *"+run+"* to run exactly this call once, or *"+cancel+"*."), "\n")
}

func figures(estimate map[string]any) string {
	var lines []string
	left := 0
	for _, name := range slices.Sorted(maps.Keys(estimate)) {
		value := estimate[name]
		if !plainName.MatchString(name) {
			name = visible(name, "")
		}
		text, plain := value.(string)
		if !plain || strings.ContainsAny(text, "\n\t") || unclear(text) {
			text = visible(value, "")
		}
		if n, ok := value.(json.Number); ok && inBytes.MatchString(name) {
			text += size(n)
		}
		line := name + ": " + text
		if len(lines) == mostFigures || utf8.RuneCountInString(line) > longFigure {
			left++
			continue
		}
		lines = append(lines, line)
	}
	out := cmp.Or(strings.Join(lines, "\n"), "The server gave no figure.")
	if left > 0 {
		out += fmt.Sprintf("\n(%d more not shown)", left)
	}
	return out
}

func size(n json.Number) string {
	value, err := n.Float64()
	if err != nil || value < 1000 {
		return ""
	}
	units := []string{"bytes", "kB", "MB", "GB", "TB", "PB"}
	i := 0
	for ; value >= 1000 && i < len(units)-1; i++ {
		value /= 1000
	}
	rounded, _ := strconv.ParseFloat(strconv.FormatFloat(value, 'g', 3, 64), 64)
	return " (" + strconv.FormatFloat(rounded, 'f', -1, 64) + " " + units[i] + ")"
}
