package depot

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"path"
	"strconv"
	"strings"
)

const (
	LargestFile   = 16 << 20
	MostBytes     = 32 << 20
	MostFiles     = 10_000
	longestTarget = 4096
	longestReason = 1000
)

type Change struct {
	Path string
	Kind string
	Mode string
}

type Work struct {
	Dir     string
	Base    string
	Commit  string
	Tree    string
	Changes []Change
}

func (w *Work) Close() error { return os.RemoveAll(w.Dir) }

type Refused struct{ Reason string }

func (r *Refused) Error() string { return "the changes were refused: " + r.Reason }

func refuse(format string, args ...any) error {
	reason := strings.ToValidUTF8(fmt.Sprintf(format, args...), "\uFFFD")
	if len(reason) > longestReason {
		reason = strings.ToValidUTF8(reason[:longestReason], "") + "…"
	}
	return &Refused{reason}
}

func unfit(ctx context.Context, err error) error {
	switch {
	case errors.Is(ctx.Err(), context.DeadlineExceeded):
		return refuse("they take too long to unpack")
	case ctx.Err() != nil:
		return ctx.Err()
	}
	return refuse("they are damaged or hold something Git does not allow (%v)", err)
}

func (d *Depot) Check(ctx context.Context, b Base, bundle []byte, commit string) (work *Work, err error) {
	if len(bundle) > MostBytes {
		return nil, refuse("they need more than %d MiB", MostBytes>>20)
	}
	if !object.MatchString(commit) {
		return nil, refuse("their commit has no valid name")
	}
	pack, err := onlyWork(bundle, b.Commit, commit)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, longestCheck)
	defer cancel()
	dir, err := os.MkdirTemp("", "work-")
	if err != nil {
		return nil, err
	}
	w := &Work{Dir: dir, Base: b.Commit, Commit: commit}
	defer func() {
		if err != nil {
			w.Close()
		}
	}()
	if err := errors.Join(initialize(ctx, dir), borrow(dir, b)); err != nil {
		return nil, err
	}
	index := bounded(ctx, dir, "index-pack", "--stdin", "--fix-thin", "--strict", "--threads=2")
	index.Stdin = bytes.NewReader(pack)
	if _, err := output(index); err != nil {
		return nil, unfit(ctx, err)
	}
	parents, err := output(bounded(ctx, dir, "rev-list", "--parents", "-n", "1", commit))
	if err != nil {
		return nil, unfit(ctx, err)
	}
	if line(parents) != commit+" "+b.Commit {
		return nil, refuse("they are not one step on the known base")
	}
	tree, err := output(bounded(ctx, dir, "rev-parse", "--verify", commit+"^{tree}"))
	if err != nil {
		return nil, unfit(ctx, err)
	}
	w.Tree = line(tree)
	return w, w.read(ctx)
}

func onlyWork(bundle []byte, base, commit string) (pack []byte, err error) {
	pack, ok := bytes.CutPrefix(bundle, []byte("# v2 git bundle\n-"+base+" \n"+commit+" "+workRef+"\n\n"))
	if !ok || !bytes.HasPrefix(pack, []byte("PACK")) {
		return nil, refuse("they hold more than one change on the known base")
	}
	return pack, nil
}

func (w *Work) read(ctx context.Context) error {
	raw, err := output(bounded(ctx, w.Dir, "diff-tree", "-r", "-z", "--raw", "--no-renames", w.Base, w.Commit))
	if err != nil {
		return unfit(ctx, err)
	}
	fields := strings.Split(strings.TrimSuffix(string(raw), "\x00"), "\x00")
	if len(raw) == 0 {
		return nil
	}
	if len(fields)/2 > MostFiles {
		return refuse("they touch %d files, more than %d", len(fields)/2, MostFiles)
	}
	var ask, targets bytes.Buffer
	var links []string
	for i := 0; i+1 < len(fields); i += 2 {
		entry := strings.Fields(strings.TrimPrefix(fields[i], ":"))
		if len(entry) != 5 {
			return errors.New("git describes the changes in an unknown way")
		}
		c := Change{Path: fields[i+1], Mode: entry[1], Kind: map[string]string{"A": "added", "D": "deleted"}[entry[4]]}
		if c.Kind == "" {
			c.Kind = "changed"
		}
		if err := allowedName(c.Path); err != nil {
			return err
		}
		switch c.Mode {
		case "000000":
		case "120000":
			links = append(links, c.Path)
			fmt.Fprintln(&ask, entry[3])
			fmt.Fprintln(&targets, entry[3])
		case "100644", "100755":
			fmt.Fprintln(&ask, entry[3])
		case "160000":
			return refuse("%s is a repository of its own (a submodule)", c.Path)
		default:
			return refuse("%s has the mode %s", c.Path, c.Mode)
		}
		w.Changes = append(w.Changes, c)
	}
	if err := w.weigh(ctx, ask.Bytes()); err != nil {
		return err
	}
	return w.follow(ctx, links, targets.Bytes())
}

func (w *Work) weigh(ctx context.Context, objects []byte) error {
	cmd := bounded(ctx, w.Dir, "cat-file", "--batch-check=%(objecttype) %(objectsize)")
	cmd.Stdin = bytes.NewReader(objects)
	raw, err := output(cmd)
	if err != nil {
		return unfit(ctx, err)
	}
	total, at := 0, 0
	for text := range strings.Lines(string(raw)) {
		kind, count, _ := strings.Cut(strings.TrimSpace(text), " ")
		n, err := strconv.Atoi(count)
		for at < len(w.Changes) && w.Changes[at].Mode == "000000" {
			at++
		}
		if kind != "blob" || err != nil || at == len(w.Changes) {
			return refuse("they lack the content of a file")
		}
		if n > LargestFile {
			return refuse("%s has %d MiB, more than %d", w.Changes[at].Path, n>>20, LargestFile>>20)
		}
		if n > longestTarget && w.Changes[at].Mode == "120000" {
			return refuse("the link %s holds %d bytes, which is no path", w.Changes[at].Path, n)
		}
		total, at = total+n, at+1
	}
	if total > 4*MostBytes {
		return refuse("they unpack to %d MiB", total>>20)
	}
	return nil
}

func (w *Work) follow(ctx context.Context, links []string, objects []byte) error {
	if len(links) == 0 {
		return nil
	}
	cmd := bounded(ctx, w.Dir, "cat-file", "--batch=%(objectsize)")
	cmd.Stdin = bytes.NewReader(objects)
	raw, err := output(cmd)
	if err != nil {
		return unfit(ctx, err)
	}
	for _, name := range links {
		size, rest, _ := bytes.Cut(raw, []byte("\n"))
		n, err := strconv.Atoi(string(size))
		if err != nil || n >= len(rest) {
			return errors.New("git shows the links in an unknown way")
		}
		if err := staysInside(name, string(rest[:n])); err != nil {
			return err
		}
		raw = rest[n+1:]
	}
	return nil
}

func allowedName(name string) error {
	if len(name) > longestTarget || strings.ContainsFunc(name, func(r rune) bool { return r < ' ' || r == 0x7f }) {
		return refuse("the name %q holds control characters or is too long", name)
	}
	for part := range strings.SplitSeq(name, "/") {
		if part == "" || part == "." || part == ".." || strings.EqualFold(part, ".git") {
			return refuse("the name %q is not allowed", name)
		}
	}
	return nil
}

func staysInside(name, target string) error {
	resolved := path.Join(path.Dir(name), target)
	if strings.Contains(strings.TrimLeft(target, "./")+"/", "/../") {
		return refuse("the link %s goes back up after it went down (%q), which another link can lead out of the project", name, target)
	}
	if path.IsAbs(target) || resolved == ".." || strings.HasPrefix(resolved, "../") || strings.ContainsRune(target, 0) || allowedName(resolved) != nil && resolved != "." {
		return refuse("the link %s leads out of the project (to %q)", name, target)
	}
	return nil
}
