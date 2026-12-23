//go:build linux

package daemon

import (
	"context"
	"errors"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"lumi/internal/sandbox"
)

const (
	aside             = ".acceptance"
	mostRecording     = 64 << 20
	longestRecording  = 120
	longestConversion = 3 * time.Minute
)

var (
	recordings = map[string]string{"video/webm": "matroska", "video/mp4": "mov"}
	asMP4      = []string{"-an", "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2", "-movflags", "+faststart"}
)

func (d *Daemon) attach(ctx context.Context, in sandbox.Path) (sandbox.Media, error) {
	c, rel, err := d.locate(in.Path)
	if err != nil {
		return sandbox.Media{}, err
	}
	if !strings.HasPrefix(rel, aside+"/") {
		return sandbox.Media{}, fail(sandbox.Refused, "it does not lie in %s/%s/, whose files never belong to the change", c.name, aside)
	}
	content, info, err := c.content(rel, mostRecording)
	if err != nil {
		return sandbox.Media{}, said(err, in.Path)
	}
	if !info.IsDir() && info.Size() > mostRecording {
		return sandbox.Media{}, fail(sandbox.TooLarge, "it has %d MiB, more than %d", info.Size()>>20, mostRecording>>20)
	}
	kind := http.DetectContentType(content)
	if kind == "image/png" {
		return d.keepMedia("screenshot-"+sum(content)[:20]+".png", content)
	}
	format := recordings[kind]
	if format == "" {
		return sandbox.Media{}, fail(sandbox.Invalid, "it is no PNG picture and no WebM or MP4 recording")
	}
	name := "video-" + sum(content)[:20] + ".mp4"
	if known, err := os.Stat(filepath.Join(d.root, ".media", name)); err == nil {
		return sandbox.Media{Name: name, Size: int(known.Size())}, nil
	}
	film, err := d.converted(ctx, content, format)
	if err != nil {
		return sandbox.Media{}, fail(sandbox.Invalid, "it cannot be converted: %v", err)
	}
	return d.keepMedia(name, film)
}

func (d *Daemon) converted(ctx context.Context, content []byte, format string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, longestConversion)
	defer cancel()
	dir, err := os.MkdirTemp(d.hidden(), "recording-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	source := filepath.Join(dir, "source")
	if err := errors.Join(os.WriteFile(source, content, 0o644), os.Chown(dir, d.worker, d.worker)); err != nil {
		return nil, err
	}
	args := append([]string{"-v", "error", "-nostdin", "-protocol_whitelist", "file", "-f", format, "-i", source, "-t", strconv.Itoa(longestRecording)}, asMP4...)
	cmd := exec.CommandContext(ctx, "ffmpeg", append(args, "film.mp4")...)
	cmd.Dir, cmd.Env = dir, d.env
	cmd.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: uint32(d.worker), Gid: uint32(d.worker)}}
	if _, err := run(cmd); err != nil {
		return nil, err
	}
	inside, err := os.OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	defer inside.Close()
	film, err := inside.OpenFile("film.mp4", os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	defer film.Close()
	return io.ReadAll(io.LimitReader(film, sandbox.MostMedia+1))
}

func (d *Daemon) keepMedia(name string, content []byte) (sandbox.Media, error) {
	if len(content) > sandbox.MostMedia {
		return sandbox.Media{}, fail(sandbox.TooLarge, "it has more than %d MiB; record a shorter flow or a smaller window", sandbox.MostMedia>>20)
	}
	at := filepath.Join(d.root, ".media", name)
	part := at + ".part"
	if err := errors.Join(os.WriteFile(part, content, 0o644), os.Rename(part, at)); err != nil {
		return sandbox.Media{}, err
	}
	return sandbox.Media{Name: name, Size: len(content)}, nil
}
