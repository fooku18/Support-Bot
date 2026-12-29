package pdf

import (
	"bytes"
	"errors"
	"strconv"
)

type (
	dict map[string]any
	name string
	ref  int
)

const (
	mostTokens = 200_000
	deepest    = 64
)

var errSyntax = errors.New("syntax")

type parser struct {
	src         []byte
	pos, tokens int
}

func isSpace(c byte) bool { return bytes.IndexByte([]byte("\x00\t\n\f\r "), c) >= 0 }

func isRegular(c byte) bool { return !isSpace(c) && bytes.IndexByte([]byte("()<>[]{}/%"), c) < 0 }

func (p *parser) skip() {
	for p.pos < len(p.src) {
		switch c := p.src[p.pos]; {
		case isSpace(c):
			p.pos++
		case c == '%':
			for p.pos < len(p.src) && p.src[p.pos] != '\n' && p.src[p.pos] != '\r' {
				p.pos++
			}
		default:
			return
		}
	}
}

func (p *parser) has(token string) bool {
	if !bytes.HasPrefix(p.src[min(p.pos, len(p.src)):], []byte(token)) {
		return false
	}
	p.pos += len(token)
	return true
}

func (p *parser) word() string {
	start := p.pos
	for p.pos < len(p.src) && isRegular(p.src[p.pos]) {
		p.pos++
	}
	return string(p.src[start:p.pos])
}

func (p *parser) value(depth int) (any, error) {
	p.skip()
	p.tokens++
	if depth > deepest || p.tokens > mostTokens || p.pos >= len(p.src) {
		return nil, errSyntax
	}
	switch {
	case p.has("<<"):
		return p.dict(depth)
	case p.has("["):
		return p.array(depth)
	case p.has("("):
		return nil, p.text()
	case p.has("<"):
		end := bytes.IndexByte(p.src[p.pos:], '>')
		if end < 0 {
			p.pos = len(p.src)
			return nil, errSyntax
		}
		p.pos += end + 1
		return nil, nil
	case p.has("/"):
		return p.name(), nil
	}
	word := p.word()
	switch word {
	case "null", "true", "false":
		return nil, nil
	}
	if n, err := strconv.Atoi(word); err == nil {
		return p.reference(n), nil
	}
	if _, err := strconv.ParseFloat(word, 64); err != nil {
		return nil, errSyntax
	}
	return nil, nil
}

func (p *parser) reference(n int) any {
	back := p.pos
	p.skip()
	if _, err := strconv.ParseUint(p.word(), 10, 32); err == nil && n >= 0 {
		p.skip()
		if p.word() == "R" {
			return ref(n)
		}
	}
	p.pos = back
	return n
}

func (p *parser) name() name {
	raw := p.word()
	out := make([]byte, 0, len(raw))
	for i := 0; i < len(raw); i++ {
		if raw[i] == '#' && i+2 < len(raw) {
			if n, err := strconv.ParseUint(raw[i+1:i+3], 16, 8); err == nil {
				out = append(out, byte(n))
				i += 2
				continue
			}
		}
		out = append(out, raw[i])
	}
	return name(out)
}

func (p *parser) text() error {
	for open := 1; p.pos < len(p.src); p.pos++ {
		switch p.src[p.pos] {
		case '\\':
			p.pos++
		case '(':
			open++
		case ')':
			if open--; open == 0 {
				p.pos++
				return nil
			}
		}
	}
	return errSyntax
}

func (p *parser) dict(depth int) (any, error) {
	out := dict{}
	for {
		p.skip()
		if p.has(">>") {
			return out, nil
		}
		if !p.has("/") {
			return nil, errSyntax
		}
		key := p.name()
		v, err := p.value(depth + 1)
		if err != nil {
			return nil, err
		}
		out[string(key)] = v
	}
}

func (p *parser) array(depth int) (any, error) {
	out := []any{}
	for {
		p.skip()
		if p.has("]") {
			return out, nil
		}
		v, err := p.value(depth + 1)
		if err != nil {
			return nil, err
		}
		out = append(out, v)
	}
}
