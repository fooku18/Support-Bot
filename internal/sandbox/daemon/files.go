//go:build linux

package daemon

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"syscall"

	"lumi/internal/sandbox"
)

type checkout struct {
	name  string
	dir   string
	files *os.Root
	store string
	base  string
	tree  string
	rules []string
	shown map[shown]bool

	recording sync.Mutex
	restored  string
}

type shown struct {
	rule   string
	reader string
}

func clean(given string) (string, error) {
	p := strings.TrimPrefix(strings.ReplaceAll(given, "\x00", ""), sandbox.Root+"/")
	p = path.Clean(strings.TrimLeft(p, "/"))
	if p == strings.TrimPrefix(sandbox.Root, "/") {
		p = "."
	}
	if p == ".." || strings.HasPrefix(p, "../") {
		return "", fail(sandbox.Refused, "%s is outside of the checkouts", given)
	}
	return p, nil
}

func (d *Daemon) locate(given string) (*checkout, string, error) {
	p, err := clean(given)
	if err != nil {
		return nil, "", err
	}
	name, rel, _ := strings.Cut(p, "/")
	d.mu.Lock()
	c := d.checkouts[name]
	d.mu.Unlock()
	if c == nil {
		return nil, "", fail(sandbox.NotFound, "%s: there is no checkout %q; paths start with the name of a checkout", given, name)
	}
	if rel == "" {
		rel = "."
	}
	for part := range strings.SplitSeq(rel+"/"+c.behind(rel), "/") {
		if strings.EqualFold(part, ".git") {
			return nil, "", fail(sandbox.Refused, "%s belongs to Git; use git commands", given)
		}
	}
	return c, rel, nil
}

func (c *checkout) behind(rel string) string {
	for at := rel; at != "."; at = path.Dir(at) {
		if real, err := filepath.EvalSymlinks(filepath.Join(c.dir, at)); err == nil {
			inside, _ := filepath.Rel(c.dir, real)
			return inside
		}
	}
	return ""
}

func said(err error, given string) error {
	switch {
	case err == nil:
		return nil
	case errors.Is(err, fs.ErrNotExist), errors.Is(err, syscall.ENOTDIR):
		return fail(sandbox.NotFound, "%s: not found", given)
	case errors.Is(err, syscall.ENOTEMPTY):
		return fail(sandbox.Refused, "%s is not empty; pass recursive to delete it with its content", given)
	case errors.Is(err, fs.ErrExist):
		return fail(sandbox.Exists, "%s exists already", given)
	case full(err):
		return err
	case strings.Contains(err.Error(), "escapes"):
		return fail(sandbox.Refused, "%s leads out of the checkout through a link", given)
	}
	return fail(sandbox.Refused, "%s: %v", given, err)
}

func (d *Daemon) stat(_ context.Context, in sandbox.Path) (sandbox.File, error) {
	if p, err := clean(in.Path); err != nil || p == "." {
		return sandbox.File{Dir: true}, err
	}
	c, rel, err := d.locate(in.Path)
	if err != nil {
		return sandbox.File{}, err
	}
	info, err := c.files.Stat(rel)
	if err != nil {
		return sandbox.File{}, said(err, in.Path)
	}
	return sandbox.File{Size: info.Size(), Dir: info.IsDir(), Modified: info.ModTime().UTC()}, nil
}

func (d *Daemon) read(_ context.Context, in sandbox.Path) (sandbox.File, error) {
	c, rel, err := d.locate(in.Path)
	if err != nil {
		return sandbox.File{}, err
	}
	content, info, err := c.content(rel, sandbox.MostRead)
	if err != nil {
		return sandbox.File{}, said(err, in.Path)
	}
	if info.IsDir() {
		return sandbox.File{}, fail(sandbox.Invalid, "%s is a directory; list it with list_files", in.Path)
	}
	if info.Size() > sandbox.MostRead {
		return sandbox.File{}, fail(sandbox.TooLarge, "%s has %d bytes, above the %d byte read limit; search it with grep or read it with a command", in.Path, info.Size(), sandbox.MostRead)
	}
	return sandbox.File{Content: content, Sum: sum(content), Size: info.Size(), Modified: info.ModTime().UTC()}, nil
}

func (c *checkout) content(rel string, most int64) ([]byte, fs.FileInfo, error) {
	f, err := c.files.OpenFile(rel, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || info.IsDir() || info.Size() > most {
		return nil, info, err
	}
	if !info.Mode().IsRegular() {
		return nil, info, errors.New("it is no regular file")
	}
	content, err := io.ReadAll(io.LimitReader(f, most))
	return content, info, err
}

func sum(content []byte) string {
	s := sha256.Sum256(content)
	return hex.EncodeToString(s[:])
}

func (d *Daemon) write(_ context.Context, in sandbox.Write) (sandbox.Answer, error) {
	c, rel, err := d.locate(in.Path)
	if err != nil {
		return sandbox.Answer{}, err
	}
	if rel == "." {
		return sandbox.Answer{}, fail(sandbox.Refused, "%s is a checkout, not a file", in.Path)
	}
	if err := c.replace(rel, in, d.worker); err != nil {
		if _, known := errors.AsType[*sandbox.Failure](err); known {
			return sandbox.Answer{}, err
		}
		return sandbox.Answer{}, said(err, in.Path)
	}
	return sandbox.Answer{Answer: in.Answer}, nil
}

func (c *checkout) replace(rel string, in sandbox.Write, owner int) error {
	mode := os.FileMode(0o644)
	info, err := c.files.Lstat(rel)
	switch {
	case errors.Is(err, fs.ErrNotExist):
		if in.Sum != "" {
			return fail(sandbox.Stale, "%s was deleted meanwhile; read it again", in.Path)
		}
		if err := c.mkdirs(path.Dir(rel), owner); err != nil {
			return err
		}
	case err != nil:
		return err
	case in.New:
		return fail(sandbox.Exists, "%s exists already", in.Path)
	case info.IsDir():
		return fail(sandbox.Refused, "%s is a directory", in.Path)
	case !info.Mode().IsRegular():
		return fail(sandbox.Refused, "%s is a link; change the file it leads to", in.Path)
	default:
		mode = info.Mode().Perm()
		if in.Sum == "" {
			break
		}
		if now, _, err := c.content(rel, sandbox.MostRead); err != nil || sum(now) != in.Sum {
			return fail(sandbox.Stale, "%s changed meanwhile; read it again", in.Path)
		}
	}
	aside := path.Join(path.Dir(rel), ".lumi-"+rand.Text())
	f, err := c.files.OpenFile(aside, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	_, err = f.Write(in.Content)
	err = errors.Join(err, f.Chmod(mode), f.Chown(owner, owner), f.Close())
	if err == nil {
		err = c.files.Rename(aside, rel)
	}
	if err != nil {
		c.files.Remove(aside)
	}
	return err
}

func (c *checkout) mkdirs(rel string, owner int) error {
	if rel == "." {
		return nil
	}
	if info, err := c.files.Stat(rel); err == nil {
		if !info.IsDir() {
			return syscall.ENOTDIR
		}
		return nil
	}
	if err := c.mkdirs(path.Dir(rel), owner); err != nil {
		return err
	}
	if err := c.files.Mkdir(rel, 0o755); err != nil && !errors.Is(err, fs.ErrExist) {
		return err
	}
	return c.files.Lchown(rel, owner, owner)
}

func (d *Daemon) mkdir(_ context.Context, in sandbox.MakeDir) (struct{}, error) {
	c, rel, err := d.locate(in.Path)
	if err != nil {
		return struct{}{}, err
	}
	if parent := path.Dir(rel); !in.Parents {
		if _, err := c.files.Stat(parent); err != nil {
			return struct{}{}, said(err, path.Dir(in.Path))
		}
	}
	return struct{}{}, said(c.mkdirs(rel, d.worker), in.Path)
}

func (d *Daemon) delete(_ context.Context, in sandbox.Delete) (struct{}, error) {
	c, rel, err := d.locate(in.Path)
	if err != nil {
		return struct{}{}, err
	}
	if rel == "." {
		return struct{}{}, fail(sandbox.Refused, "%s is a whole checkout; it stays", in.Path)
	}
	if _, err := c.files.Lstat(rel); err != nil {
		return struct{}{}, said(err, in.Path)
	}
	if in.Recursive {
		return struct{}{}, said(c.files.RemoveAll(rel), in.Path)
	}
	return struct{}{}, said(c.files.Remove(rel), in.Path)
}
