package gitlabapi

import (
	"bytes"
	"cmp"
	"context"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"
)

type Log struct {
	Text  string
	From  int64
	To    int64
	Total int64
	More  bool
}

type tail struct {
	kept []byte
	size int
}

func (t *tail) Write(p []byte) (int, error) {
	t.kept = append(t.kept, p...)
	if len(t.kept) > 4*t.size {
		t.kept = append(t.kept[:0], t.kept[len(t.kept)-t.size:]...)
	}
	return len(p), nil
}

func (c *Client) openLog(ctx context.Context, project string, job int64) (*http.Response, error) {
	r, err := request(nil, []string{"projects", project, "jobs", strconv.FormatInt(job, 10), "trace"})
	if err != nil {
		return nil, err
	}
	res, err := c.api.Open(ctx, r)
	if err != nil {
		return nil, c.inWords(err)
	}
	if strings.HasPrefix(res.Header.Get("Content-Type"), "text/html") {
		res.Body.Close()
		return nil, &Strange{c.host}
	}
	return res, nil
}

func (c *Client) LogEnd(ctx context.Context, project string, job int64, size int) (Log, error) {
	res, err := c.openLog(ctx, project, job)
	if err != nil {
		return Log{}, err
	}
	defer res.Body.Close()
	last := &tail{size: size + 1}
	total, err := io.Copy(last, res.Body)
	if err != nil {
		return Log{}, err
	}
	text, log := last.kept, Log{To: total, Total: total}
	if total > int64(size) {
		text = text[len(text)-size-1:]
		text = text[afterLine(text):]
		log.From = total - int64(cmp.Or(len(text), size))
	}
	log.Text = string(text)
	return log, nil
}

func (c *Client) LogFrom(ctx context.Context, project string, job, offset int64, size int) (Log, error) {
	res, err := c.openLog(ctx, project, job)
	if err != nil {
		return Log{}, err
	}
	defer res.Body.Close()
	before := min(offset, 1)
	skipped, err := io.CopyN(io.Discard, res.Body, offset-before)
	if err != nil && err != io.EOF {
		return Log{}, err
	}
	read, err := io.ReadAll(io.LimitReader(res.Body, before+int64(size)+1))
	if err != nil {
		return Log{}, err
	}
	total := skipped + int64(len(read))
	if total < offset {
		return Log{From: total, To: total, Total: total}, nil
	}
	text := read[before:]
	log := Log{From: offset, To: offset + int64(min(len(text), size)), Total: total}
	if len(text) > size {
		log.Total, log.More = res.ContentLength, true
		text = text[:bytes.LastIndexByte(text[:size], '\n')+1]
	}
	partial := 0
	if before > 0 && read[0] != '\n' {
		partial = afterLine(text)
	}
	if partial < len(text) {
		log.From, log.To = offset+int64(partial), offset+int64(len(text))
		log.Text = string(text[partial:])
	}
	return log, nil
}

func afterLine(text []byte) int {
	if i := bytes.IndexByte(text, '\n'); i >= 0 {
		return i + 1
	}
	return len(text)
}

var (
	section = regexp.MustCompile(`section_(start|end):\d+:([A-Za-z0-9_.-]+)(?:\[[^\]\n]*\])?\r?(?:\x1b\[0?K)?`)
	escape  = regexp.MustCompile(`\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b\n]*(?:\x07|\x1b\\)|\x1b[ -/]+[0-~]|\x1b[@-Z\\-_]`)
	control = regexp.MustCompile(`[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]`)
	stamp   = regexp.MustCompile(`^\d{4}-\d\d-\d\dT(\d\d:\d\d:\d\d)\.\d+Z [0-9a-f]{2}[EO]([ +]|$)`)
)

func Readable(log string) string {
	log = section.ReplaceAllStringFunc(log, func(marker string) string {
		m := section.FindStringSubmatch(marker)
		if m[1] == "start" {
			return "[section " + m[2] + "] "
		}
		return "[end section " + m[2] + "] "
	})
	log = control.ReplaceAllString(escape.ReplaceAllString(log, ""), "")
	var clocks, lines []string
	for line := range strings.SplitSeq(log, "\n") {
		line, clock := strings.TrimSuffix(line, "\r"), ""
		if m := stamp.FindStringSubmatch(line); m != nil {
			line, clock = line[len(m[0]):], m[1]+" "
			if m[2] == "+" && len(lines) > 0 {
				lines[len(lines)-1] += line
				continue
			}
		}
		clocks, lines = append(clocks, clock), append(lines, line)
	}
	for i, line := range lines {
		states := strings.FieldsFunc(line, func(r rune) bool { return r == '\r' })
		if len(states) > 0 {
			line = states[len(states)-1]
		}
		lines[i] = strings.TrimRight(clocks[i]+line, " \r")
	}
	return strings.Join(lines, "\n")
}
