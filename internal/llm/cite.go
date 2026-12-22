package llm

import (
	"net/url"
	"regexp"
	"slices"
	"strings"
)

var markdownLink = regexp.MustCompile(`\[(?:[^\[\]\\]|\\.)*\]\([^()\s]*\)`)

func webAddress(raw string) (host, address string) {
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" || u.User != nil {
		return "", ""
	}
	return strings.TrimPrefix(u.Hostname(), "www."), strings.NewReplacer("(", "%28", ")", "%29").Replace(u.String())
}

func citeAfter(text, page string) string {
	host, address := webAddress(page)
	if address == "" || strings.Contains(text, "("+address+")") {
		return text
	}
	return text + " ([" + host + "](" + address + "))"
}

type span struct {
	Type  string
	URL   string
	Title string
	Start int `json:"start_index"`
	End   int `json:"end_index"`
}

func citeWithin(text string, cited []span) string {
	letters := []rune(text)
	var links [][2]int
	for _, at := range markdownLink.FindAllStringIndex(text, -1) {
		start := len([]rune(text[:at[0]]))
		links = append(links, [2]int{start, start + len([]rune(text[at[0]:at[1]]))})
	}
	slices.SortStableFunc(cited, func(a, b span) int { return a.Start - b.Start })
	var out strings.Builder
	done := 0
	for _, c := range cited {
		_, address := webAddress(c.URL)
		if address == "" || c.Start < done || c.End <= c.Start || c.End > len(letters) {
			continue
		}
		if slices.ContainsFunc(links, func(l [2]int) bool { return l[0] < c.End && l[1] > c.Start }) {
			continue
		}
		words := string(letters[c.Start:c.End])
		if strings.TrimSpace(words) == "" || strings.ContainsAny(words, "\r\n") {
			continue
		}
		out.WriteString(string(letters[done:c.Start]))
		out.WriteString("[" + strings.NewReplacer(`\`, `\\`, "[", `\[`, "]", `\]`).Replace(words) + "](" + address + ")")
		done = c.End
	}
	return out.String() + string(letters[done:])
}
