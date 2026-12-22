package cloudflare

import (
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
)

type variable string

type field struct {
	name      string
	arguments map[string]any
}

type query struct {
	operations []string
	defaults   map[string]any
	fields     []field
}

var (
	ignored = regexp.MustCompile(`^(?:[\s,\x{FEFF}]+|#[^\r\n]*)+`)
	lexeme  = regexp.MustCompile(`^(?:("""(?s:(?:\\"""|.)*?)""")|("(?:[^"\\\r\n]|\\.)*")|([_A-Za-z][_0-9A-Za-z]*)|(-?[0-9][0-9.eE+-]*)|(\.\.\.|[!$&():=@\[\]{|}]))`)
)

const (
	end = iota
	blockText
	text
	name
	number
	mark
)

type token struct {
	kind int
	text string
}

type parser struct {
	tokens   []token
	query    query
	constant bool
	err      error
}

func parse(source string) (query, error) {
	p := parser{query: query{defaults: map[string]any{}}}
	for {
		source = source[len(ignored.FindString(source)):]
		if source == "" {
			break
		}
		m := lexeme.FindStringSubmatch(source)
		if m == nil {
			return query{}, fmt.Errorf("query is not valid GraphQL (unexpected %.20q)", source)
		}
		kind := slices.IndexFunc(m[1:], func(s string) bool { return s != "" }) + 1
		p.tokens = append(p.tokens, token{kind, m[0]})
		source = source[len(m[0]):]
	}
	for len(p.tokens) > 0 {
		p.definition()
	}
	return p.query, p.err
}

func (p *parser) peek() token {
	if len(p.tokens) == 0 {
		return token{}
	}
	return p.tokens[0]
}

func (p *parser) next() token {
	t := p.peek()
	if t.kind == end {
		p.fail(t)
		return t
	}
	p.tokens = p.tokens[1:]
	return t
}

func (p *parser) fail(at token) {
	what := "an early end"
	if at.kind != end {
		what = fmt.Sprintf("unexpected %.20q", at.text)
	}
	if p.err == nil {
		p.err = fmt.Errorf("query is not valid GraphQL (%s)", what)
	}
	p.tokens = nil
}

func (p *parser) is(texts ...string) bool {
	t := p.peek()
	return (t.kind == mark || t.kind == name) && slices.Contains(texts, t.text)
}

func (p *parser) skip(texts ...string) bool {
	found := p.is(texts...)
	if found {
		p.next()
	}
	return found
}

func (p *parser) must(mark string) {
	if !p.skip(mark) {
		p.fail(p.peek())
	}
}

func (p *parser) name() string {
	t := p.next()
	if t.kind != name && p.err == nil {
		p.fail(t)
	}
	return t.text
}

func (p *parser) definition() {
	switch {
	case p.is("{"):
		p.query.operations = append(p.query.operations, "query")
	case p.is("query", "mutation", "subscription"):
		p.query.operations = append(p.query.operations, p.next().text)
		if p.peek().kind == name {
			p.next()
		}
		if p.is("(") {
			p.variables()
		}
	case p.skip("fragment"):
		p.name()
		p.must("on")
		p.name()
	default:
		p.fail(p.peek())
	}
	p.directives()
	p.selections()
}

func (p *parser) variables() {
	p.must("(")
	for p.err == nil && !p.skip(")") {
		p.must("$")
		called := p.name()
		p.must(":")
		for p.is("[", "]", "!") || p.peek().kind == name {
			p.next()
		}
		if p.skip("=") {
			p.constant = true
			p.query.defaults[called] = p.value()
			p.constant = false
		}
		p.directives()
	}
}

func (p *parser) directives() {
	for p.skip("@") {
		p.name()
		p.arguments()
	}
}

func (p *parser) selections() {
	p.must("{")
	for p.err == nil && !p.skip("}") {
		if p.skip("...") {
			if !p.is("on", "@", "{") {
				p.name()
				p.directives()
				continue
			}
			if p.skip("on") {
				p.name()
			}
			p.directives()
			p.selections()
			continue
		}
		f := field{name: p.name()}
		if p.skip(":") {
			f.name = p.name()
		}
		f.arguments = p.arguments()
		p.query.fields = append(p.query.fields, f)
		p.directives()
		if p.is("{") {
			p.selections()
		}
	}
}

func (p *parser) arguments() map[string]any {
	if !p.skip("(") {
		return nil
	}
	return p.pairs(")")
}

func (p *parser) pairs(until string) map[string]any {
	out := map[string]any{}
	for p.err == nil && !p.skip(until) {
		at := p.peek()
		key := p.name()
		p.must(":")
		if _, twice := out[key]; twice {
			p.fail(at)
		}
		out[key] = p.value()
	}
	return out
}

func (p *parser) value() any {
	switch {
	case !p.constant && p.skip("$"):
		return variable(p.name())
	case p.skip("{"):
		return p.pairs("}")
	case p.skip("["):
		out := []any{}
		for p.err == nil && !p.skip("]") {
			out = append(out, p.value())
		}
		return out
	}
	switch t := p.next(); t.kind {
	case text:
		var plain string
		if json.Unmarshal([]byte(t.text), &plain) != nil {
			return t.text
		}
		return plain
	case blockText:
		return strings.TrimSpace(strings.Trim(t.text, `"`))
	case name, number:
		return json.Number(t.text)
	default:
		p.fail(t)
		return nil
	}
}

func (q query) readsOnly() error {
	if len(q.operations) != 1 {
		return errors.New("query must contain exactly one operation")
	}
	if q.operations[0] != "query" {
		return fmt.Errorf("only read queries are allowed (%s refused); Cloudflare access is read-only", q.operations[0])
	}
	return nil
}

func filtered(filter any, tag string, given map[string]any) error {
	object, _ := filled(filter, given).(map[string]any)
	named := false
	for key, value := range object {
		if key != tag && key != tag+"_in" {
			return fmt.Errorf("the filter may only name %s or %s_in", tag, tag)
		}
		value = filled(value, given)
		list, ok := value.([]any)
		if !ok {
			list = []any{value}
		}
		for _, one := range list {
			if _, named = filled(one, given).(string); !named {
				return fmt.Errorf("%s must be a string, a list of strings or a variable with one", tag)
			}
		}
	}
	if !named {
		return fmt.Errorf("a filter by %s is missing", tag)
	}
	return nil
}

func tagged(value any, tag string, given map[string]any, below bool) []string {
	var out []string
	switch v := filled(value, given).(type) {
	case map[string]any:
		for key, one := range v {
			out = append(out, tagged(one, tag, given, below || key == tag || key == tag+"_in")...)
		}
	case []any:
		for _, one := range v {
			out = append(out, tagged(one, tag, given, below)...)
		}
	default:
		if below {
			out = append(out, fmt.Sprint(v))
		}
	}
	return out
}

func filled(value any, given map[string]any) any {
	if v, ok := value.(variable); ok {
		return given[string(v)]
	}
	return value
}
