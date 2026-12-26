package pdf

import (
	"bytes"
	"compress/zlib"
	"errors"
	"io"
	"strconv"
	"sync"
	"time"
)

var (
	ErrEncrypted  = errors.New("encrypted PDF")
	ErrUnreadable = errors.New("not a readable PDF")
)

const (
	mostUnpacked = 64 << 20
	mostObjects  = 500_000
	longest      = 5 * time.Second
	readsPerByte = 16
)

type place struct {
	src []byte
	at  int
}

type document struct {
	objects        map[int]place
	root           any
	encrypted      bool
	unpacked, work int
	now            func() time.Time
	until          time.Time
	seen           map[ref]bool
	count, most    int
}

var oneAtATime sync.Mutex

func Pages(data []byte, most int) (int, error) { return pages(data, most, time.Now) }

func pages(data []byte, most int, now func() time.Time) (int, error) {
	if !bytes.HasPrefix(data, []byte("%PDF-")) {
		return 0, ErrUnreadable
	}
	oneAtATime.Lock()
	defer oneAtATime.Unlock()
	d := &document{objects: map[int]place{}, seen: map[ref]bool{}, most: most, work: readsPerByte*len(data) + 1<<20, now: now, until: now().Add(longest)}
	if err := d.index(data); err != nil {
		return 0, ErrUnreadable
	}
	if d.encrypted {
		return 0, ErrEncrypted
	}
	catalog, _ := d.resolve(d.root).(dict)
	if err := d.walk(catalog["Pages"], 0); err != nil || d.count == 0 {
		return 0, ErrUnreadable
	}
	return d.count, nil
}

func (d *document) parse(p place) (any, int, error) {
	in := &parser{src: p.src, pos: p.at}
	v, err := in.value(0)
	if d.work -= in.pos - p.at + 1; d.work < 0 || len(d.objects) > mostObjects || d.now().After(d.until) {
		return nil, in.pos, errWork
	}
	return v, in.pos, err
}

var errWork = errors.New("too much work")

func (d *document) resolve(v any) any {
	for range deepest {
		r, ok := v.(ref)
		if !ok {
			return v
		}
		p, ok := d.objects[int(r)]
		if !ok {
			return nil
		}
		v, _, _ = d.parse(p)
	}
	return nil
}

func (d *document) walk(v any, depth int) error {
	if depth > deepest || d.work < 0 {
		return ErrUnreadable
	}
	node, ok := d.resolve(v).(dict)
	if !ok {
		return ErrUnreadable
	}
	kids, inner := node["Kids"]
	if !inner {
		if kind := node["Type"]; kind != nil && kind != name("Page") {
			return ErrUnreadable
		}
		d.count++
		return nil
	}
	if r, ok := v.(ref); ok {
		if d.seen[r] {
			return ErrUnreadable
		}
		d.seen[r] = true
	}
	all, ok := d.resolve(kids).([]any)
	if !ok {
		return ErrUnreadable
	}
	for _, kid := range all {
		if err := d.walk(kid, depth+1); err != nil {
			return err
		}
		if d.count > d.most {
			return nil
		}
	}
	return nil
}

func finder(data []byte, word string) func(from int) int {
	at := -1
	return func(from int) int {
		if at < from {
			at = len(data)
			if i := bytes.Index(data[from:], []byte(word)); i >= 0 {
				at = from + i
			}
		}
		return at
	}
}

func (d *document) index(data []byte) error {
	object, trailer := finder(data, "obj"), finder(data, "trailer")
	for pos := 0; ; {
		at, end := object(pos), trailer(pos)
		if at == len(data) && end == len(data) {
			return nil
		}
		if end < at {
			pos = end + len("trailer")
			v, _, err := d.parse(place{data, pos})
			if errors.Is(err, errWork) {
				return err
			}
			d.note(v)
			continue
		}
		pos = at + len("obj")
		number, ok := numberBefore(data, at)
		if !ok {
			continue
		}
		here := place{data, pos}
		v, after, err := d.parse(here)
		if errors.Is(err, errWork) {
			return err
		}
		if err != nil {
			continue
		}
		d.objects[number] = here
		pos = after
		head, ok := v.(dict)
		if !ok {
			continue
		}
		body, after, ok := stream(data, after, head)
		if !ok {
			continue
		}
		pos = after
		switch head["Type"] {
		case name("XRef"):
			d.note(v)
		case name("ObjStm"):
			if err := d.unpack(head, body); err != nil {
				return err
			}
		}
	}
}

func (d *document) note(v any) {
	t, _ := v.(dict)
	if t["Root"] != nil {
		d.root = t["Root"]
	}
	d.encrypted = d.encrypted || t["Encrypt"] != nil
}

func numberBefore(data []byte, at int) (int, bool) {
	back := func(ok func(byte) bool) int {
		n := 0
		for at > 0 && ok(data[at-1]) && n < 20 {
			at--
			n++
		}
		return n
	}
	digit := func(c byte) bool { return c >= '0' && c <= '9' }
	if back(isSpace) == 0 || back(digit) == 0 || back(isSpace) == 0 {
		return 0, false
	}
	end := at
	if back(digit) == 0 {
		return 0, false
	}
	n, err := strconv.Atoi(string(data[at:end]))
	return n, err == nil
}

func stream(data []byte, at int, head dict) (body []byte, after int, ok bool) {
	p := &parser{src: data, pos: at}
	p.skip()
	if !p.has("stream") {
		return nil, at, false
	}
	p.has("\r")
	p.has("\n")
	start := p.pos
	if n, ok := head["Length"].(int); ok && n >= 0 && n <= len(data)-start {
		p.pos = start + n
		p.skip()
		if p.has("endstream") {
			return data[start : start+n], p.pos, true
		}
	}
	end := bytes.Index(data[start:], []byte("endstream"))
	if end < 0 {
		return nil, len(data), true
	}
	return data[start : start+end], start + end + len("endstream"), true
}

func single(v any) any {
	if all, ok := v.([]any); ok && len(all) == 1 {
		return all[0]
	}
	return v
}

func (d *document) unpack(head dict, body []byte) error {
	if filter := single(head["Filter"]); filter != nil {
		options, _ := single(head["DecodeParms"]).(dict)
		if predictor, _ := options["Predictor"].(int); filter != name("FlateDecode") || predictor > 1 {
			return nil
		}
		r, err := zlib.NewReader(bytes.NewReader(body))
		if err != nil {
			return nil
		}
		left := mostUnpacked - d.unpacked
		body, err = io.ReadAll(io.LimitReader(r, int64(left)+1))
		if len(body) > left {
			return errWork
		}
		d.unpacked += len(body)
		d.work += readsPerByte * len(body)
		if err != nil && !errors.Is(err, zlib.ErrChecksum) {
			return nil
		}
	}
	count, _ := head["N"].(int)
	first, _ := head["First"].(int)
	p := &parser{src: body}
	for range min(count, mostTokens) {
		p.skip()
		number, err := strconv.Atoi(p.word())
		p.skip()
		offset, err2 := strconv.Atoi(p.word())
		if err != nil || err2 != nil || offset < 0 || first < 0 || first >= len(body) || offset >= len(body)-first {
			return nil
		}
		d.objects[number] = place{body, first + offset}
	}
	return nil
}
