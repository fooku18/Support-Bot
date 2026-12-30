package ui

import (
	"bytes"
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"fmt"
	"html/template"
	"net/http"
	"path"
	"strings"
	"sync"
	"time"
	"unicode"
)

//go:embed *.html style.css
var files embed.FS

type page struct {
	*visit
	Title  string
	Sub    string
	State  *state
	Back   *link
	Tabs   []link
	Notice string
	Data   any
	Cards  []template.HTML
}

type state struct{ Tone, Word, Detail string }

type card struct {
	name string
	load func(*visit) (any, error)
}

func (u *UI) addCard(place, name string, load func(*visit) (any, error)) {
	u.cards[place] = append(u.cards[place], card{name, load})
}

func (p page) Style() string { return "/style.css?v=" + styleVersion() }

func (p page) Main() []link { return p.links(everywhere) }

func (p page) Administration() []link { return p.links(administration) }

func (p page) OfWorkspace() []link { return p.links(ofWorkspace, inWorkspace(p.Workspace.TeamID)...) }

func (p page) Admin() bool { return p.Session.Admin }

var styleVersion = sync.OnceValue(func() string {
	sheet, _ := files.ReadFile("style.css")
	sum := sha256.Sum256(sheet)
	return hex.EncodeToString(sum[:6])
})

var pages = sync.OnceValue(func() map[string]*template.Template {
	names, _ := files.ReadDir(".")
	shared := template.Must(template.New("").Funcs(functions).ParseFS(files, "layout.html", "parts.html"))
	out := map[string]*template.Template{}
	for _, f := range names {
		if name, ok := strings.CutSuffix(f.Name(), path.Ext(f.Name())); ok && path.Ext(f.Name()) == ".html" && name != "layout" && name != "parts" {
			out[name] = template.Must(template.Must(shared.Clone()).ParseFS(files, f.Name()))
		}
	}
	return out
})

func (v *visit) show(name string, p page) error {
	p.visit = v
	p.Notice = v.takeNotice()
	for _, c := range v.cards[name] {
		data, err := c.load(v)
		if err != nil {
			return err
		}
		if data == nil {
			continue
		}
		inner := p
		inner.Data = data
		html, err := render(c.name, "body", inner)
		if err != nil {
			return err
		}
		p.Cards = append(p.Cards, template.HTML(html))
	}
	html, err := render(name, "layout.html", p)
	if err != nil {
		return err
	}
	return v.write("text/html; charset=utf-8", html)
}

func render(name, part string, p page) ([]byte, error) {
	t := pages()[name]
	if t == nil {
		return nil, fmt.Errorf("there is no page %q", name)
	}
	var out bytes.Buffer
	err := t.ExecuteTemplate(&out, part, p)
	return out.Bytes(), err
}

func (u *UI) style(w http.ResponseWriter, _ *http.Request) {
	sheet, _ := files.ReadFile("style.css")
	w.Header().Set("Content-Type", "text/css; charset=utf-8")
	w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	w.Write(sheet)
}

var functions = template.FuncMap{
	"icon":     icon,
	"time":     func(t time.Time) string { return t.UTC().Format("2006-01-02 15:04 UTC") },
	"initials": initials,
	"count":    count,
	"with":     func(parent page, data any) page { parent.Data = data; return parent },
	"list":     func(values ...any) []any { return values },
	"day":      day,
	"usd":      usd,
	"grouped":  grouped,
	"short":    short,
	"share":    share,
	"duration": duration,
	"priced":   ofPriced,
	"purpose":  purpose,
	"usedIn":   usedIn,
	"slack":    func(channel, thread string) string { return slackLink(channel, thread, "") },
	"part":     func(n, of int) int { return n * 100 / max(1, of) },
}

func count(n int, word string) string {
	if n == 1 {
		return "1 " + word
	}
	return grouped(n) + " " + word + "s"
}

func initials(name string) string {
	words := strings.FieldsFunc(name, func(r rune) bool { return !unicode.IsLetter(r) && !unicode.IsDigit(r) })
	switch len(words) {
	case 0:
		return "?"
	case 1:
		return string([]rune(words[0])[:min(2, len([]rune(words[0])))])
	}
	return string([]rune(words[0])[:1]) + string([]rune(words[1])[:1])
}

func icon(name string) (template.HTML, error) {
	shape, ok := icons[name]
	if !ok {
		return "", fmt.Errorf("there is no icon %q", name)
	}
	return template.HTML(`<svg class="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">` + shape + `</svg>`), nil
}

var icons = map[string]string{
	"logo":        `<path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/><path d="M8 12h.01"/><path d="M12 12h.01"/><path d="M16 12h.01"/>`,
	"overview":    `<path d="M3 10.5 12 3l9 7.5"/><path d="M5 9v11a1 1 0 0 0 1 1h4v-6h4v6h4a1 1 0 0 0 1-1V9"/>`,
	"workspaces":  `<path d="m12 2 9 5-9 5-9-5 9-5z"/><path d="m3 12 9 5 9-5"/><path d="m3 17 9 5 9-5"/>`,
	"accounts":    `<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>`,
	"key":         `<circle cx="7.5" cy="15.5" r="5.5"/><path d="m21 2-9.6 9.6"/><path d="m15.5 7.5 3 3L22 7l-3-3"/>`,
	"audit":       `<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M16 13H8"/><path d="M16 17H8"/><path d="M10 9H8"/>`,
	"channels":    `<path d="M4 9h16"/><path d="M4 15h16"/><path d="M10 3 8 21"/><path d="M16 3l-2 18"/>`,
	"direct":      `<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>`,
	"lock":        `<rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>`,
	"alert":       `<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>`,
	"trash":       `<path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>`,
	"connections": `<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>`,
	"plus":        `<path d="M12 5v14"/><path d="M5 12h14"/>`,
	"chevron":     `<path d="m9 18 6-6-6-6"/>`,
	"menu":        `<path d="M4 6h16"/><path d="M4 12h16"/><path d="M4 18h16"/>`,
	"model":       `<rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/><path d="M9 1v3"/><path d="M15 1v3"/><path d="M9 20v3"/><path d="M15 20v3"/><path d="M20 9h3"/><path d="M20 14h3"/><path d="M1 9h3"/><path d="M1 14h3"/>`,
	"skills":      `<path d="M12 7v14"/><path d="M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z"/>`,
	"text":        `<path d="M4 7V4h16v3"/><path d="M9 20h6"/><path d="M12 4v16"/>`,
	"analytics":   `<path d="M3 3v18h18"/><path d="M8 17v-5"/><path d="M13 17V8"/><path d="M18 17v-8"/>`,
	"download":    `<path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 21h14"/>`,
	"bot":         `<rect x="3" y="8" width="18" height="12" rx="2"/><path d="M12 8V4"/><circle cx="12" cy="3" r="1"/><path d="M8 14h.01"/><path d="M16 14h.01"/>`,
}
