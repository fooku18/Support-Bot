package codemode

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"strconv"
	"sync"
	"time"

	"lumi/internal/cron"
	"lumi/internal/tool"
)

const (
	mostReads   = 50
	readsAtOnce = 16
	mostInput   = 100_000
	mostOutput  = 48_000
	longestLine = 1 << 20
	pause       = 10 * time.Millisecond
)

var tooLarge = &problem{"OutputLimitError", fmt.Sprintf("the script's result and logs exceed %d bytes; return only the data needed", mostOutput)}

type read func(ctx context.Context, call, name string, input json.RawMessage) (tool.Result, error)

type start struct {
	Code      string            `json:"code"`
	Functions map[string]string `json:"functions"`
	Limits    map[string]int    `json:"limits"`
}

type frame struct {
	ID    int             `json:"id"`
	Tool  string          `json:"tool"`
	Input json.RawMessage `json:"input"`
	Zone  *string         `json:"zone"`
	At    int64           `json:"at"`
	Log   *string         `json:"log"`
	Done  *outcome        `json:"done"`
	Large bool            `json:"large"`
}

type bridge struct {
	ctx     context.Context
	stop    context.CancelCauseFunc
	read    read
	calls   sync.WaitGroup
	slots   chan struct{}
	answers chan []byte
	made    int
	open    int
	in      []byte
	zones   map[string]*time.Location
	out     bytes.Buffer
	logs    []string
	logged  int
	done    *outcome
}

func newBridge(ctx context.Context, stop context.CancelCauseFunc, do read) *bridge {
	return &bridge{ctx: ctx, stop: stop, read: do, slots: make(chan struct{}, readsAtOnce), answers: make(chan []byte), zones: map[string]*time.Location{}}
}

func (b *bridge) begin(code string, functions map[string]string) error {
	line, err := json.Marshal(start{code, functions, map[string]int{"reads": mostReads, "input": mostInput, "output": mostOutput}})
	b.in = append(line, '\n')
	return err
}

func (b *bridge) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	if len(b.in) == 0 {
		if b.open == 0 {
			return 0, io.EOF
		}
		select {
		case <-b.ctx.Done():
			return 0, io.EOF
		case b.in = <-b.answers:
			b.open--
		case <-time.After(pause):
			b.in = []byte("\n")
		}
	}
	n := copy(p, b.in)
	b.in = b.in[n:]
	return n, nil
}

func (b *bridge) Write(p []byte) (int, error) {
	for rest, whole := p, true; whole; {
		if b.ctx.Err() != nil {
			return 0, b.ctx.Err()
		}
		var line []byte
		line, rest, whole = bytes.Cut(rest, []byte("\n"))
		if b.out.Len()+len(line) > longestLine {
			b.stop(&problem{"Error", "the script broke the connection to its functions"})
			return 0, io.ErrShortWrite
		}
		b.out.Write(line)
		if whole {
			b.receive(b.out.Bytes())
			b.out.Reset()
		}
	}
	return len(p), nil
}

func (b *bridge) receive(line []byte) {
	var f frame
	if json.Unmarshal(line, &f) != nil {
		return
	}
	switch {
	case f.Large:
		b.done = failed(tooLarge)
	case f.Done != nil:
		b.done = f.Done
	case f.Log != nil:
		b.log(*f.Log)
	case f.Zone != nil:
		b.in = b.clocks(*f.Zone, time.UnixMilli(f.At))
	case f.Tool != "" && b.made < mostReads:
		b.made++
		b.open++
		name := strconv.Itoa(b.made)
		b.calls.Go(func() { b.call(name, f) })
	}
}

func (b *bridge) clocks(name string, at time.Time) []byte {
	zone := b.zones[name]
	if zone == nil {
		var err error
		if zone, err = cron.Zone(name); err != nil {
			return []byte("null\n")
		}
		b.zones[name] = zone
	}
	at = at.In(zone)
	return fmt.Appendf(nil, `{"year":%d,"month":%d,"day":%d,"hour":%d,"minute":%d,"second":%d,"weekday":%q,"iso":%q}`+"\n",
		at.Year(), at.Month(), at.Day(), at.Hour(), at.Minute(), at.Second(), at.Weekday().String(), at.Format("2006-01-02T15:04:05-07:00"))
}

func (b *bridge) log(line string) {
	if b.logged += len(line) + 1; b.logged > mostOutput {
		b.stop(tooLarge)
		return
	}
	b.logs = append(b.logs, line)
}

func (b *bridge) call(name string, f frame) {
	select {
	case <-b.ctx.Done():
		return
	case b.slots <- struct{}{}:
	}
	defer func() {
		<-b.slots
		if cause := recover(); cause != nil {
			b.stop(fmt.Errorf("a read of the script crashed: %v", cause))
		}
	}()
	result, err := b.read(b.ctx, name, f.Tool, f.Input)
	if err != nil {
		b.stop(err)
		return
	}
	select {
	case <-b.ctx.Done():
	case b.answers <- answer(f.ID, result):
	}
}

func answer(id int, r tool.Result) []byte {
	var body bytes.Buffer
	how := "text"
	switch {
	case r.Refused:
		how = "refused"
	case r.Error:
		how = "failed"
	case json.Compact(&body, []byte(r.Text)) == nil:
		return fmt.Appendf(nil, "%d data\n%s\n", id, body.Bytes())
	}
	text, _ := json.Marshal(r.Text)
	return fmt.Appendf(nil, "%d %s\n%s\n", id, how, text)
}
