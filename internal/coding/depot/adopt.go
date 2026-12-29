package depot

import (
	"bytes"
	"context"
	"fmt"
)

func (d *Depot) Adopt(ctx context.Context, r Remote, branch, base, head string) (*Work, []byte, error) {
	b, err := d.Again(ctx, r, branch, base)
	if err != nil {
		return nil, nil, err
	}
	commit, pack, err := d.oneStep(ctx, r, b, head)
	if err != nil {
		return nil, nil, err
	}
	bundle := append([]byte("# v2 git bundle\n-"+base+" \n"+commit+" "+workRef+"\n\n"), pack...)
	work, err := d.Check(ctx, b, bundle, commit)
	return work, bundle, err
}

func (d *Depot) oneStep(ctx context.Context, r Remote, b Base, head string) (commit string, pack []byte, err error) {
	dir, unlock := d.lock(r.URL)
	defer unlock()
	if err := fetch(ctx, dir, r, "--depth=1", head); err != nil {
		return "", nil, err
	}
	raw, err := git(ctx, dir, "rev-parse", "--verify", head+"^{tree}")
	if err != nil {
		return "", nil, err
	}
	here := &Work{Dir: dir}
	if commit, err = here.make(ctx, line(raw), b.Commit, "work", Person{"lumi", "lumi@localhost"}); err != nil {
		return "", nil, err
	}
	cmd := command(ctx, dir, "pack-objects", "--revs", "--thin", "--stdout", "-q")
	cmd.Stdin = bytes.NewReader([]byte(commit + "\n^" + b.Commit + "\n"))
	var out, errs bytes.Buffer
	cmd.Stdout, cmd.Stderr = &limited{&out, MostBytes}, &errs
	if err := cmd.Run(); err != nil {
		if out.Len() >= MostBytes {
			return "", nil, refuse("they need more than %d MiB", MostBytes>>20)
		}
		return "", nil, fmt.Errorf("pack the changes: %w: %s", err, tail(errs.String()))
	}
	return commit, out.Bytes(), nil
}

type limited struct {
	to   *bytes.Buffer
	most int
}

func (l *limited) Write(p []byte) (int, error) {
	room := l.most - l.to.Len()
	if len(p) <= room {
		return l.to.Write(p)
	}
	l.to.Write(p[:room])
	return room, fmt.Errorf("it is larger than %d MiB", l.most>>20)
}
