//go:build linux

package daemon

import (
	"bytes"
	"context"
	"io/fs"
	"path"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"lumi/internal/sandbox"
)

const (
	mostEntries    = 20_000
	largestScanned = 4 << 20
	longestLine    = 500
	longestSearch  = 30 * time.Second
)

func (d *Daemon) names() []string {
	d.mu.Lock()
	defer d.mu.Unlock()
	var out []string
	for name := range d.checkouts {
		out = append(out, name)
	}
	slices.Sort(out)
	return out
}

func (d *Daemon) under(given string) (roots []string, err error) {
	p, err := clean(given)
	if err != nil {
		return nil, err
	}
	if p == "." {
		return d.names(), nil
	}
	return []string{p}, nil
}

func (d *Daemon) walk(ctx context.Context, c *checkout, rel string, ignored bool) ([]string, error) {
	if !ignored {
		out, err := d.git(ctx, c, nil, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--deduplicate", "--", rel)
		if err != nil {
			return nil, err
		}
		files := strings.Split(strings.TrimSuffix(string(out), "\x00"), "\x00")
		if len(out) == 0 {
			files = nil
		}
		slices.Sort(files)
		return files, nil
	}
	var files []string
	err := fs.WalkDir(c.files.FS(), rel, func(p string, e fs.DirEntry, err error) error {
		switch {
		case err != nil && p == rel:
			return err
		case err != nil:
			return nil
		case ctx.Err() != nil:
			return ctx.Err()
		case e.IsDir() && e.Name() == ".git":
			return fs.SkipDir
		case !e.IsDir():
			files = append(files, p)
		}
		if len(files) > 10*mostEntries {
			return fs.SkipAll
		}
		return nil
	})
	return files, err
}

func below(rel, file string) string {
	if rel == "." {
		return file
	}
	return strings.TrimPrefix(strings.TrimPrefix(file, rel), "/")
}

func hidden(below string) bool {
	return strings.HasPrefix(below, ".") || strings.Contains(below, "/.")
}

func (d *Daemon) list(ctx context.Context, in sandbox.List) (sandbox.Listed, error) {
	out := sandbox.Listed{Entries: []sandbox.Entry{}}
	given, err := clean(in.Path)
	if err != nil {
		return out, err
	}
	roots, err := d.under(in.Path)
	if err != nil {
		return out, err
	}
	keep, err := filter(in)
	if err != nil {
		return out, err
	}
	for _, root := range roots {
		c, rel, err := d.locate(root)
		if err != nil {
			return out, err
		}
		if info, err := c.files.Stat(rel); err != nil {
			return out, said(err, in.Path)
		} else if !info.IsDir() {
			return out, fail(sandbox.Invalid, "%s is a file; read it with read_file", in.Path)
		}
		files, err := d.walk(ctx, c, rel, in.Ignored)
		if err != nil {
			return out, err
		}
		seen := map[string]bool{}
		narrowed := in.Extension != "" || len(in.Patterns) > 0
		add := func(p string, dir bool) {
			if !seen[p] {
				seen[p] = true
				out.Entries = append(out.Entries, sandbox.Entry{Path: p, Dir: dir})
			}
		}
		prefix := ""
		if given == "." {
			prefix = c.name + "/"
			add(c.name, true)
		}
		for _, file := range files {
			if len(out.Entries) >= mostEntries {
				out.Cut = true
				return out, nil
			}
			if !in.Hidden && hidden(below(rel, file)) || in.Exclude != "" && strings.Contains(file, in.Exclude) {
				continue
			}
			if _, err := c.files.Lstat(file); err != nil {
				continue
			}
			shown := prefix + below(rel, file)
			if narrowed && !keep(shown) {
				continue
			}
			parts := strings.Split(shown, "/")
			for i := 1; i < len(parts) && i <= in.Depth; i++ {
				add(strings.Join(parts[:i], "/"), true)
			}
			if len(parts) <= in.Depth && !in.Dirs {
				add(shown, false)
			}
		}
	}
	return out, nil
}

func filter(in sandbox.List) (func(string) bool, error) {
	var patterns []*regexp.Regexp
	for _, p := range in.Patterns {
		pattern, err := glob(strings.TrimPrefix(p, "./"))
		if err != nil {
			return nil, err
		}
		patterns = append(patterns, pattern)
	}
	return func(file string) bool {
		return strings.HasSuffix(file, in.Extension) &&
			(len(patterns) == 0 || slices.ContainsFunc(patterns, func(p *regexp.Regexp) bool { return p.MatchString(file) }))
	}, nil
}

func (d *Daemon) search(ctx context.Context, in sandbox.Search) (sandbox.Matches, error) {
	out := sandbox.Matches{Files: []sandbox.Found{}}
	expression := in.Pattern
	if in.IgnoreCase {
		expression = "(?i)" + expression
	}
	pattern, err := regexp.Compile(expression)
	if err != nil {
		return out, fail(sandbox.Invalid, "the pattern is not a valid regular expression (RE2, without lookaround): %v", err)
	}
	base, wanted := splitGlob(strings.TrimPrefix(in.Path, "./"))
	keep := func(string) bool { return true }
	if wanted != "" {
		match, err := glob(wanted)
		if err != nil {
			return out, err
		}
		keep = match.MatchString
	}
	roots, err := d.under(base)
	if err != nil {
		return out, err
	}
	top, _ := clean(base)
	limited, cancel := context.WithTimeout(ctx, longestSearch)
	defer cancel()
	for _, root := range roots {
		c, rel, err := d.locate(root)
		if err != nil {
			return out, err
		}
		info, err := c.files.Stat(rel)
		if err != nil {
			return out, said(err, in.Path)
		}
		files := []string{rel}
		if info.IsDir() {
			if files, err = d.walk(limited, c, rel, false); err != nil && limited.Err() == nil {
				return out, err
			}
		}
		files = slices.DeleteFunc(files, func(file string) bool {
			shown := below(rel, file)
			if top == "." {
				shown = path.Join(c.name, file)
			}
			return info.IsDir() && (!in.Hidden && hidden(shown) || !keep(shown))
		})
		c.scan(limited, files, pattern, in, &out)
		if out.Partly != "" {
			break
		}
	}
	return out, nil
}

func (c *checkout) scan(ctx context.Context, files []string, pattern *regexp.Regexp, in sandbox.Search, out *sandbox.Matches) {
	found, large := make([]*sandbox.Found, len(files)), make([]bool, len(files))
	var next, count atomic.Int64
	var wait sync.WaitGroup
	for range runtime.GOMAXPROCS(0) {
		wait.Go(func() {
			for {
				i := int(next.Add(1)) - 1
				if i >= len(files) || ctx.Err() != nil || count.Load() >= sandbox.MostMatches {
					return
				}
				if found[i], large[i] = c.matches(files[i], pattern, in); found[i] != nil {
					count.Add(int64(matched(found[i])))
				}
			}
		})
	}
	wait.Wait()
	for i, f := range found {
		if large[i] {
			out.Large = append(out.Large, c.name+"/"+files[i])
		}
		if f == nil {
			continue
		}
		if out.Count >= sandbox.MostMatches {
			out.Partly = "matches"
			return
		}
		out.Files = append(out.Files, *f)
		out.Count += matched(f)
	}
	switch {
	case ctx.Err() != nil:
		out.Partly = "time"
	case out.Count >= sandbox.MostMatches:
		out.Partly = "matches"
	}
}

func matched(f *sandbox.Found) int {
	n := 0
	for _, line := range f.Lines {
		if line.Column > 0 {
			n++
		}
	}
	return n
}

func (c *checkout) matches(file string, pattern *regexp.Regexp, in sandbox.Search) (found *sandbox.Found, large bool) {
	if info, err := c.files.Lstat(file); err != nil || !info.Mode().IsRegular() {
		return nil, false
	}
	content, info, err := c.content(file, largestScanned)
	if err == nil && info.Size() > largestScanned {
		return nil, true
	}
	if err != nil || bytes.IndexByte(content[:min(len(content), 8<<10)], 0) >= 0 || !pattern.Match(content) && !strings.ContainsAny(pattern.String(), "^$") {
		return nil, false
	}
	lines := strings.Split(string(content), "\n")
	columns := map[int]int{}
	order := []int{}
	for i, line := range lines {
		at := pattern.FindStringIndex(strings.TrimSuffix(line, "\r"))
		if at == nil {
			continue
		}
		columns[i] = utf8.RuneCountInString(line[:at[0]]) + 1
		order = append(order, i)
		if len(order) == in.PerFile || len(order) >= sandbox.MostMatches {
			break
		}
	}
	if len(order) == 0 {
		return nil, false
	}
	found = &sandbox.Found{Path: c.name + "/" + file}
	last := -1
	for _, i := range order {
		for j := max(last+1, i-in.Context); j <= min(len(lines)-1, i+in.Context); j++ {
			found.Lines = append(found.Lines, sandbox.Line{Number: j + 1, Column: columns[j], Text: short(lines[j])})
			last = j
		}
	}
	return found, false
}

func short(line string) string {
	line = strings.TrimSuffix(line, "\r")
	if utf8.RuneCountInString(line) <= longestLine {
		return line
	}
	return string([]rune(line)[:longestLine]) + "..."
}
