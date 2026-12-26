package gitlabtool

import (
	"encoding/json"
	"fmt"
	"unicode/utf8"

	"lumi/internal/gitlabapi"
	"lumi/internal/redact"
	"lumi/internal/tool"
)

const (
	maxRows    = 40_000
	maxFile    = 30_000
	maxLog     = 45_000
	maxPatch   = 20_000
	maxText    = 12_000
	maxMatch   = 3_000
	maxExcerpt = 240
	nearCut    = 1_000
)

type answer struct {
	Data     any      `json:"data"`
	Warnings []string `json:"warnings,omitempty"`
}

func (a *answer) warn(format string, args ...any) {
	a.Warnings = append(a.Warnings, fmt.Sprintf(format, args...))
}

func compact(v any) (json.RawMessage, error) {
	r, err := tool.JSON(v)
	return json.RawMessage(r.Text), err
}

func fit[T any](all []T, at gitlabapi.Page, page, perPage int, shape func(*T)) (answer, error) {
	var a answer
	rows, size := []json.RawMessage{}, 0
	for i := range all {
		if shape != nil {
			shape(&all[i])
		}
		row, err := compact(all[i])
		if err != nil {
			return a, err
		}
		if size += len(row) + 1; size > maxRows && len(rows) > 0 {
			break
		}
		rows = append(rows, row)
	}
	a.Data = rows
	if kept := len(rows); kept < len(all) {
		done := (page-1)*perPage + kept
		again := ""
		if n := done % kept; n > 0 {
			again = fmt.Sprintf(" (its first %d rows repeat)", n)
		}
		a.warn("only rows 1-%d of the %d on page %d fit here; read on with page %d and per_page %d%s before treating the list as complete", kept, len(all), page, done/kept+1, kept, again)
	} else if at.Next > 0 || !at.Told && len(all) >= perPage {
		a.warn("more rows may follow after page %d (%d rows); read page %d before treating the list as complete", page, len(all), page+1)
	}
	return a, nil
}

func cut(text string, room int) string {
	end := fitting(text, room)
	if end == len(text) {
		return text
	}
	from, to := max(0, end-nearCut), min(len(text), end+nearCut)
	kept := redact.Secrets(text[from:end])
	if same := shared(kept, redact.Secrets(text[from:to])); same < len(kept) {
		kept = kept[:same] + redact.Mark
	}
	return fmt.Sprintf("%s%s\n[cut: %d more bytes]", text[:from], kept, len(text)-end)
}

func shared(a, b string) int {
	i := 0
	for i < min(len(a), len(b)) && a[i] == b[i] {
		i++
	}
	for i < len(a) && i > 0 && !utf8.RuneStart(a[i]) {
		i--
	}
	return i
}

func fitting(text string, room int) int {
	size := 0
	for i, r := range text {
		if size += width(r); size > room {
			return i
		}
	}
	return len(text)
}

func width(r rune) int {
	switch {
	case r == '"' || r == '\\' || r == '\n' || r == '\r' || r == '\t':
		return 2
	case r < ' ' || r == utf8.RuneError || r == '\u2028' || r == '\u2029':
		return 6
	}
	return utf8.RuneLen(r)
}

func widthOf(text string) int {
	size := 0
	for _, r := range text {
		size += width(r)
	}
	return size
}
