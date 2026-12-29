package atlassian

import (
	"cmp"
	"encoding/xml"
	"errors"
	"io"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

type element struct {
	name  string
	text  string
	attrs map[string]string
	kids  []*element
}

func qualified(n xml.Name) string {
	if n.Space == "" {
		return n.Local
	}
	return n.Space + ":" + n.Local
}

func pageText(storage string) string {
	root, err := parsePage(storage)
	text := join(root.pieces(-1))
	if err != nil {
		text = strings.TrimSpace(text + "\n[the rest of this page cannot be read]")
	}
	return text
}

func parsePage(storage string) (*element, error) {
	d := xml.NewDecoder(strings.NewReader("<page>" + storage + "</page>"))
	d.Strict = false
	d.Entity = xml.HTMLEntity
	root := &element{}
	open := []*element{root}
	for {
		token, err := d.Token()
		if errors.Is(err, io.EOF) {
			return root, nil
		}
		if err != nil {
			return root, err
		}
		in := open[len(open)-1]
		switch t := token.(type) {
		case xml.StartElement:
			e := &element{name: qualified(t.Name), attrs: map[string]string{}}
			for _, a := range t.Attr {
				e.attrs[qualified(a.Name)] = a.Value
			}
			in.kids = append(in.kids, e)
			open = append(open, e)
		case xml.EndElement:
			open = open[:len(open)-1]
		case xml.CharData:
			in.kids = append(in.kids, &element{text: string(t)})
		}
	}
}

var spaces = regexp.MustCompile(`[ \t\r\n\x{00a0}]+`)

func (e *element) inner(depth int) []piece {
	if depth > deepest && len(e.kids) > 0 {
		return tooDeep
	}
	var out []piece
	for _, kid := range e.kids {
		out = append(out, kid.pieces(depth+1)...)
	}
	return out
}

func (e *element) pieces(depth int) []piece {
	switch e.name {
	case "":
		if e.text != "" {
			return inline(spaces.ReplaceAllString(e.text, " "))
		}
	case "p", "div":
		return block(join(e.inner(depth)))
	case "h1", "h2", "h3", "h4", "h5", "h6":
		return heading(int(e.name[1]-'0'), join(e.inner(depth)))
	case "ul":
		var out []piece
		for _, text := range e.items(depth) {
			out = append(out, item("-", text)...)
		}
		return out
	case "ol":
		first, err := strconv.Atoi(e.attrs["start"])
		if err != nil {
			first = 1
		}
		return numbered(first, e.items(depth))
	case "blockquote":
		return quote(join(e.inner(depth)))
	case "pre":
		return code("", e.raw())
	case "code":
		return inline("`" + e.raw() + "`")
	case "s", "del", "strike":
		return inline(struck(join(e.inner(depth))))
	case "a":
		return inline(link(join(e.inner(depth)), e.attrs["href"]))
	case "br":
		return inline("\n")
	case "hr":
		return block("---")
	case "tr":
		return row(e.items(depth))
	case "time":
		return inline(e.attrs["datetime"])
	case "img":
		return inline(named("image", cmp.Or(e.attrs["alt"], e.attrs["src"])))
	case "ac:image":
		return inline(named("image", cmp.Or(e.attrs["ac:alt"], e.target())))
	case "ac:emoticon":
		return inline(cmp.Or(e.attrs["ac:emoji-fallback"], ":"+e.attrs["ac:name"]+":"))
	case "ac:link":
		return inline(link(e.linkText(depth), e.target()))
	case "ac:task":
		return e.task(depth)
	case "ac:structured-macro", "ac:macro":
		return e.macro(depth)
	case "script", "style", "ac:placeholder", "ac:parameter", "ac:adf-attribute", "ac:adf-fallback":
		return nil
	}
	return e.inner(depth)
}

func (e *element) items(depth int) []string {
	if depth > deepest {
		return []string{join(tooDeep)}
	}
	var out []string
	for _, kid := range e.kids {
		if slices.Contains([]string{"li", "td", "th"}, kid.name) {
			out = append(out, join(kid.inner(depth+1)))
		} else if kid.name != "" {
			out = append(out, join(kid.pieces(depth+1)))
		}
	}
	return out
}

func (e *element) kid(name string) *element {
	for _, kid := range e.kids {
		if kid.name == name {
			return kid
		}
	}
	return &element{}
}

func (e *element) raw() string {
	var b strings.Builder
	e.writeRaw(&b)
	return b.String()
}

func (e *element) writeRaw(b *strings.Builder) {
	b.WriteString(e.text)
	if e.name == "br" {
		b.WriteByte('\n')
	}
	for _, kid := range e.kids {
		kid.writeRaw(b)
	}
}

func (e *element) target() string {
	for _, kid := range e.kids {
		if id := kid.attrs["ri:account-id"]; id != "" {
			return "@" + id
		}
		for _, name := range []string{"ri:content-title", "ri:filename", "ri:value", "ri:space-key", "ri:key"} {
			if value := kid.attrs[name]; strings.HasPrefix(kid.name, "ri:") && value != "" {
				return value
			}
		}
	}
	return ""
}

func (e *element) linkText(depth int) string {
	return cmp.Or(join(e.kid("ac:link-body").inner(depth)), strings.TrimSpace(e.kid("ac:plain-text-link-body").raw()))
}

func (e *element) task(depth int) []piece {
	return task(strings.TrimSpace(e.kid("ac:task-status").raw()) == "complete", join(e.kid("ac:task-body").inner(depth)))
}

func (e *element) macro(depth int) []piece {
	var title, language string
	var given []string
	var out []piece
	for _, kid := range e.kids {
		switch kid.name {
		case "ac:parameter":
			value := cmp.Or(strings.TrimSpace(kid.raw()), kid.target())
			switch name := kid.attrs["ac:name"]; name {
			case "title":
				title = value
				given = append(given, value)
			case "language":
				language = value
			case "":
				given = append(given, value)
			default:
				given = append(given, name+"="+value)
			}
		case "ac:rich-text-body":
			out = append(append(out, block(title)...), kid.inner(depth)...)
		case "ac:plain-text-body":
			out = append(append(out, block(title)...), code(language, kid.raw())...)
		}
	}
	switch name := e.attrs["ac:name"]; {
	case len(out) > 0 || name == "toc" || name == "anchor":
		return out
	case name == "status":
		return inline(title)
	default:
		return inline(named("macro "+name, strings.Join(given, ", ")))
	}
}
