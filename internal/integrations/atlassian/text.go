package atlassian

import (
	"bytes"
	"fmt"
	"strings"
)

const deepest = 60

type piece struct {
	text  string
	block bool
}

var tooDeep = []piece{{text: "[…]"}}

func inline(text string) []piece { return []piece{{text: text}} }

func block(text string) []piece { return []piece{{text: strings.TrimSpace(text), block: true}} }

func join(pieces []piece) string {
	var b []byte
	fresh := true
	for _, p := range pieces {
		switch {
		case p.block && p.text != "":
			if !fresh {
				b = append(bytes.TrimRight(b, " "), '\n')
			}
			b = append(append(b, p.text...), '\n')
			fresh = true
		case !p.block:
			text := p.text
			if fresh {
				text = strings.TrimLeft(text, " ")
			}
			b = append(b, text...)
			fresh = fresh && text == "" || strings.HasSuffix(text, "\n")
		}
	}
	return strings.Trim(string(b), " \n")
}

func heading(level int, text string) []piece {
	if text == "" {
		return nil
	}
	return block(strings.Repeat("#", min(max(level, 1), 6)) + " " + text)
}

func item(marker, text string) []piece {
	return block(marker + " " + indented(text, len(marker)+1))
}

func indented(text string, by int) string {
	return strings.ReplaceAll(text, "\n", "\n"+strings.Repeat(" ", by))
}

func numbered(first int, items []string) []piece {
	var out []piece
	for i, text := range items {
		out = append(out, item(fmt.Sprintf("%d.", max(first, 0)+i), text)...)
	}
	return out
}

func task(done bool, text string) []piece {
	if done {
		return item("- [x]", text)
	}
	return item("- [ ]", text)
}

func quote(text string) []piece {
	return block("> " + strings.ReplaceAll(text, "\n", "\n> "))
}

func code(language, text string) []piece {
	fence := "```"
	for strings.Contains(text, fence) {
		fence += "`"
	}
	return block(fence + language + "\n" + strings.Trim(text, "\r\n") + "\n" + fence)
}

func row(cells []string) []piece {
	for i, text := range cells {
		cells[i] = strings.Join(strings.Fields(text), " ")
	}
	return block("| " + strings.Join(cells, " | ") + " |")
}

func struck(text string) string {
	if strings.TrimSpace(text) == "" {
		return text
	}
	return "~~" + text + "~~"
}

func link(text, address string) string {
	switch {
	case text == "":
		return address
	case address == "" || text == address:
		return text
	}
	return "[" + text + "](" + address + ")"
}

func named(what, name string) string {
	if name == "" {
		return "[" + what + "]"
	}
	return "[" + what + ": " + name + "]"
}
