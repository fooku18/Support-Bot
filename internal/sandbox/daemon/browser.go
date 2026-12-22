//go:build linux

package daemon

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	"lumi/internal/sandbox"
)

const (
	longestLoad   = 60 * time.Second
	settling      = 5 * time.Second
	framesPerTime = 25
	mostErrors    = 50
	longestError  = 500
)

var mediaName = regexp.MustCompile(`^(screenshot|video)-[0-9A-Za-z-]+\.(png|mp4)$`)

func (d *Daemon) screenshot(ctx context.Context, in sandbox.Page) (sandbox.Media, error) {
	var out sandbox.Media
	err := d.browse(ctx, in, func(p *page) error {
		var shot struct{ Data []byte }
		if err := p.call("Page.captureScreenshot", object{"format": "png"}, &shot); err != nil {
			return err
		}
		out = sandbox.Media{Name: mediaFile("screenshot", "png"), Size: len(shot.Data), Errors: p.errors}
		return os.WriteFile(filepath.Join(d.root, ".media", out.Name), shot.Data, 0o644)
	})
	return out, err
}

func (d *Daemon) video(ctx context.Context, in sandbox.Page) (sandbox.Media, error) {
	var out sandbox.Media
	err := d.browse(ctx, in, func(p *page) error {
		length := time.Duration(min(max(in.Seconds, 1), 30)) * time.Second
		if err := p.film(length); err != nil {
			return err
		}
		out = sandbox.Media{Name: mediaFile("video", "mp4"), Length: length, Errors: p.errors}
		at := filepath.Join(d.root, ".media", out.Name)
		if err := encode(ctx, p.frames, length, at); err != nil {
			os.Remove(at)
			return err
		}
		info, err := os.Stat(at)
		if err != nil {
			return err
		}
		if out.Size = int(info.Size()); out.Size > sandbox.MostMedia {
			os.Remove(at)
			return fail(sandbox.TooLarge, "the video has %d MiB, more than %d; record fewer seconds or a smaller window", out.Size>>20, sandbox.MostMedia>>20)
		}
		return nil
	})
	return out, err
}

func mediaFile(kind, extension string) string {
	return fmt.Sprintf("%s-%s-%s.%s", kind, time.Now().UTC().Format("20060102T150405Z"), strings.ToLower(rand.Text()[:8]), extension)
}

type object map[string]any

type frame struct {
	at   time.Duration
	jpeg []byte
}

type page struct {
	to      io.Writer
	from    chan message
	session string
	id      int
	errors  []string
	loaded  bool
	idle    bool
	began   time.Time
	frames  []frame
	until   time.Time
}

type message struct {
	ID     int             `json:"id"`
	Method string          `json:"method"`
	Params json.RawMessage `json:"params"`
	Result json.RawMessage `json:"result"`
	Error  *struct {
		Message string `json:"message"`
	} `json:"error"`
}

func (d *Daemon) browse(ctx context.Context, in sandbox.Page, use func(p *page) error) error {
	at, err := url.Parse(in.URL)
	if err != nil || at.Scheme != "http" && at.Scheme != "https" || at.Host == "" {
		return fail(sandbox.Invalid, "url must be an http or https address")
	}
	binary, err := exec.LookPath("chromium")
	if err != nil {
		return errors.New("there is no browser in this sandbox")
	}
	profile, err := os.MkdirTemp(filepath.Join(d.root, ".tmp"), "browser-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(profile)
	if err := os.Chown(profile, d.worker, d.worker); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute+30*time.Second)
	defer cancel()
	theirIn, ourOut, err := os.Pipe()
	if err != nil {
		return err
	}
	ourIn, theirOut, err := os.Pipe()
	if err != nil {
		return errors.Join(err, theirIn.Close(), ourOut.Close())
	}
	defer ourOut.Close()
	defer ourIn.Close()
	width, height := strconv.Itoa(in.Width), strconv.Itoa(in.Height)
	cmd := exec.Command(binary, "--headless", "--no-sandbox", "--remote-debugging-pipe", "--user-data-dir="+profile, "--window-size="+width+","+height,
		"--disable-gpu", "--disable-dev-shm-usage", "--disable-breakpad", "--disable-crash-reporter", "--hide-scrollbars", "--mute-audio", "--no-first-run", "--no-proxy-server", "about:blank")
	said := &lastWords{}
	cmd.Stderr, cmd.ExtraFiles, cmd.Dir = said, []*os.File{theirIn, theirOut}, profile
	cmd.Env = append(slices.Clone(d.env), "HOME="+profile)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true, Credential: &syscall.Credential{Uid: uint32(d.worker), Gid: uint32(d.worker)}}
	cmd.WaitDelay = time.Second
	err = cmd.Start()
	theirIn.Close()
	theirOut.Close()
	if err != nil {
		return fmt.Errorf("the browser does not start: %w", err)
	}
	defer func() {
		syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		cmd.Wait()
	}()
	stopped := context.AfterFunc(ctx, func() { syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) })
	defer stopped()
	p := &page{to: ourOut, from: listen(ourIn), until: time.Now().Add(longestLoad)}
	if err = p.open(in); err == nil {
		p.until = time.Now().Add(longestLoad)
		err = use(p)
	}
	if errors.Is(err, errClosed) {
		return fmt.Errorf("the browser ended: %s", or(said.String(), "it gave no reason"))
	}
	return err
}

var errClosed = errors.New("the browser ended")

func listen(from io.Reader) chan message {
	out := make(chan message, 1000)
	go func() {
		defer close(out)
		decoder := json.NewDecoder(&withoutZeros{from})
		for {
			var m message
			if decoder.Decode(&m) != nil {
				return
			}
			out <- m
		}
	}()
	return out
}

type withoutZeros struct{ from io.Reader }

func (w *withoutZeros) Read(p []byte) (int, error) {
	n, err := w.from.Read(p)
	for i := range p[:n] {
		if p[i] == 0 {
			p[i] = '\n'
		}
	}
	return n, err
}

func (p *page) send(method string, params any) (int, error) {
	p.id++
	raw, err := json.Marshal(object{"id": p.id, "method": method, "params": params, "sessionId": p.session})
	if p.session == "" {
		raw, err = json.Marshal(object{"id": p.id, "method": method, "params": params})
	}
	if err != nil {
		return 0, err
	}
	if _, err := p.to.Write(append(raw, 0)); err != nil {
		return 0, errClosed
	}
	return p.id, nil
}

func (p *page) call(method string, params, into any) error {
	id, err := p.send(method, params)
	if err != nil {
		return err
	}
	var answer message
	if err := p.wait(p.until, func(m message) bool { answer = m; return m.ID == id }); err != nil {
		return fmt.Errorf("%s: %w", method, err)
	}
	if answer.Error != nil {
		return fmt.Errorf("the browser refuses %s: %s", method, answer.Error.Message)
	}
	if into == nil {
		return nil
	}
	return json.Unmarshal(answer.Result, into)
}

var errLate = errors.New("the page took too long")

func (p *page) wait(until time.Time, found func(m message) bool) error {
	limit := time.NewTimer(time.Until(until))
	defer limit.Stop()
	for {
		select {
		case m, open := <-p.from:
			if !open {
				return errClosed
			}
			p.notice(m)
			if found(m) {
				return nil
			}
		case <-limit.C:
			return errLate
		}
	}
}

func (p *page) notice(m message) {
	var e struct {
		Type, Name string
		Args       []struct {
			Value       any
			Description string
		}
		ExceptionDetails struct {
			Text      string
			Exception struct{ Description string }
		}
		Entry struct{ Level, Text, URL string }
		Data  []byte
		ID    int `json:"sessionId"`
	}
	json.Unmarshal(m.Params, &e)
	switch m.Method {
	case "Runtime.consoleAPICalled":
		if e.Type != "error" {
			return
		}
		var words []string
		for _, a := range e.Args {
			words = append(words, or(a.Description, fmt.Sprint(a.Value)))
		}
		p.wrong(strings.Join(words, " "))
	case "Runtime.exceptionThrown":
		p.wrong(or(e.ExceptionDetails.Exception.Description, e.ExceptionDetails.Text))
	case "Log.entryAdded":
		if e.Entry.Level == "error" {
			p.wrong(strings.TrimSpace(e.Entry.Text + " " + e.Entry.URL))
		}
	case "Page.loadEventFired":
		p.loaded = true
	case "Page.lifecycleEvent":
		p.idle = p.idle || p.loaded && e.Name == "networkIdle"
	case "Page.screencastFrame":
		now := frame{time.Since(p.began), e.Data}
		if last := len(p.frames) - 1; last > 0 && now.at-p.frames[last].at < time.Second/framesPerTime {
			p.frames[last].jpeg = now.jpeg
		} else {
			p.frames = append(p.frames, now)
		}
		p.send("Page.screencastFrameAck", object{"sessionId": e.ID})
	}
}

func (p *page) wrong(text string) {
	if len(p.errors) < mostErrors {
		p.errors = append(p.errors, strings.ToValidUTF8(text[:min(len(text), longestError)], ""))
	}
}

func (p *page) open(in sandbox.Page) error {
	var target struct{ TargetID string }
	if err := p.call("Target.createTarget", object{"url": "about:blank"}, &target); err != nil {
		return err
	}
	var attached struct{ SessionID string }
	if err := p.call("Target.attachToTarget", object{"targetId": target.TargetID, "flatten": true}, &attached); err != nil {
		return err
	}
	p.session = attached.SessionID
	for _, one := range []struct {
		method string
		params object
	}{
		{"Page.enable", object{}}, {"Runtime.enable", object{}}, {"Log.enable", object{}}, {"Page.setLifecycleEventsEnabled", object{"enabled": true}},
		{"Emulation.setDeviceMetricsOverride", object{"width": in.Width, "height": in.Height, "deviceScaleFactor": 1, "mobile": false}},
	} {
		if err := p.call(one.method, one.params, nil); err != nil {
			return err
		}
	}
	p.loaded, p.idle = false, false
	var went struct{ ErrorText string }
	if err := p.call("Page.navigate", object{"url": in.URL}, &went); err != nil {
		return err
	}
	if went.ErrorText != "" {
		return fail(sandbox.Refused, "%s cannot be opened: %s", in.URL, went.ErrorText)
	}
	if !p.loaded {
		if err := p.wait(p.until, func(message) bool { return p.loaded }); err != nil {
			return fmt.Errorf("%s did not load: %w", in.URL, err)
		}
	}
	if !p.idle {
		if err := p.wait(time.Now().Add(settling), func(message) bool { return p.idle }); err != nil && !errors.Is(err, errLate) {
			return err
		}
	}
	return nil
}

func (p *page) film(length time.Duration) error {
	var first struct{ Data []byte }
	if err := p.call("Page.captureScreenshot", object{"format": "jpeg", "quality": 85}, &first); err != nil {
		return err
	}
	p.began, p.frames = time.Now(), []frame{{0, first.Data}}
	if err := p.call("Page.startScreencast", object{"format": "jpeg", "quality": 85}, nil); err != nil {
		return err
	}
	if err := p.wait(p.began.Add(length), func(message) bool { return false }); !errors.Is(err, errLate) {
		return err
	}
	return nil
}

func encode(ctx context.Context, frames []frame, length time.Duration, to string) error {
	ctx, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, "ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-f", "image2pipe", "-c:v", "mjpeg", "-framerate", strconv.Itoa(framesPerTime), "-i", "-",
		"-an", "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2", "-movflags", "+faststart", to)
	var said bytes.Buffer
	cmd.Stderr = &said
	in, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	at := 0
	for i := range int(length.Seconds()) * framesPerTime {
		for at+1 < len(frames) && frames[at+1].at <= time.Duration(i)*time.Second/framesPerTime {
			at++
		}
		if _, err := in.Write(frames[at].jpeg); err != nil {
			break
		}
	}
	in.Close()
	if err := cmd.Wait(); err != nil {
		return fmt.Errorf("the video was not written: %w: %s", err, strings.TrimSpace(said.String()))
	}
	return nil
}
