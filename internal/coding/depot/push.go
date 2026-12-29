package depot

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os/exec"
	"regexp"
	"strings"
	"time"
)

const (
	ownRef      = "refs/lumi/own"
	targetRef   = "refs/lumi/target"
	longestLook = time.Minute
	longestPush = 10 * time.Minute
	mostNamed   = 20
)

type Head struct {
	Commit string
	Tree   string
	Author string
	Title  string
}

type Person struct {
	Name, Email string
}

func (w *Work) Look(ctx context.Context, r Remote, branch, target string) (own, into Head, err error) {
	limited, cancel := context.WithTimeout(ctx, longestLook)
	defer cancel()
	cmd, err := r.command(limited, w.Dir, "ls-remote", "-q", r.URL, "refs/heads/"+branch, "refs/heads/"+target)
	if err != nil {
		return own, into, err
	}
	raw, err := output(cmd)
	if err != nil {
		return own, into, err
	}
	var refs []string
	for text := range strings.Lines(string(raw)) {
		switch _, name, _ := strings.Cut(strings.TrimSpace(text), "\t"); name {
		case "refs/heads/" + branch:
			refs = append(refs, "+"+name+":"+ownRef)
		case "refs/heads/" + target:
			refs = append(refs, "+"+name+":"+targetRef)
		}
	}
	if len(refs) == 0 {
		return own, into, nil
	}
	if _, err := git(ctx, w.Dir, "update-ref", baseRef, w.Base); err != nil {
		return own, into, err
	}
	if err := fetch(ctx, w.Dir, r, append([]string{"--depth=1"}, refs...)...); err != nil {
		return own, into, err
	}
	for _, ref := range refs {
		_, at, _ := strings.Cut(ref, ":")
		raw, err := git(ctx, w.Dir, "show", "-s", "--format=%H%x00%T%x00%an%x00%s", at)
		if err != nil {
			return own, into, err
		}
		parts := append(strings.Split(line(raw), "\x00"), "", "", "")
		if found := (Head{parts[0], parts[1], parts[2], parts[3]}); at == ownRef {
			own = found
		} else {
			into = found
		}
	}
	return own, into, nil
}

func (w *Work) BaseTree(ctx context.Context) (string, error) {
	raw, err := git(ctx, w.Dir, "rev-parse", "--verify", w.Base+"^{tree}")
	return line(raw), err
}

func (w *Work) Make(ctx context.Context, parent, message string, by Person) (commit string, err error) {
	return w.make(ctx, w.Tree, parent, message, by)
}

func (w *Work) make(ctx context.Context, tree, parent, message string, by Person) (commit string, err error) {
	args := []string{"commit-tree", tree, "-F", "-"}
	if parent != "" {
		args = append(args, "-p", parent)
	}
	cmd := command(ctx, w.Dir, args...)
	cmd.Stdin = strings.NewReader(message)
	cmd.Env = append(cmd.Env, "GIT_AUTHOR_NAME="+by.Name, "GIT_AUTHOR_EMAIL="+by.Email, "GIT_COMMITTER_NAME="+by.Name, "GIT_COMMITTER_EMAIL="+by.Email)
	raw, err := output(cmd)
	return line(raw), err
}

type NotPushed struct {
	Moved  bool
	Reason string
}

func (n *NotPushed) Error() string { return n.Reason }

func (w *Work) Push(ctx context.Context, r Remote, branch, over, commit string) error {
	ctx, cancel := context.WithTimeout(ctx, longestPush)
	defer cancel()
	ref := "refs/heads/" + branch
	cmd, err := r.command(ctx, w.Dir, "-c", "http.lowSpeedTime=300", "-c", "push.negotiate=true", "push", "--porcelain", "--force-with-lease="+ref+":"+over, r.URL, commit+":"+ref)
	if err != nil {
		return &NotPushed{Reason: err.Error()}
	}
	var said, more capped
	cmd.Stdout, cmd.Stderr = &said, &more
	err = cmd.Run()
	if err == nil {
		return nil
	}
	if no := refusal(string(said.text), string(more.text)); no != nil {
		return no
	}
	return fmt.Errorf("the push broke off: %w: %s", err, tail(string(more.text)))
}

var (
	httpRefusal = regexp.MustCompile(`(?:returned error: |HTTP )(4\d\d)`)
	rejected    = regexp.MustCompile(`^\[(?:remote )?rejected\]`)
	overtaken   = regexp.MustCompile(`stale info|fetch first|failed to update ref|cannot lock ref|incorrect old value`)
)

func refusal(said, more string) *NotPushed {
	var own, reasons []string
	for text := range strings.Lines(more) {
		told, remote := strings.CutPrefix(strings.TrimSpace(text), "remote:")
		switch {
		case remote && strings.Trim(told, " =") != "":
			reasons = append(reasons, strings.TrimSpace(told))
		case strings.Contains(text, "push negotiation failed"):
			own = nil
		case !remote:
			own = append(own, text)
		}
	}
	reason := strings.Join(reasons, " ")
	for text := range strings.Lines(said) {
		if !strings.HasPrefix(text, "!\t") {
			continue
		}
		if _, why, _ := strings.Cut(strings.TrimSpace(text[2:]), "\t"); rejected.MatchString(why) {
			return &NotPushed{Moved: overtaken.MatchString(why), Reason: strings.TrimSpace(why + " " + reason)}
		}
	}
	git := strings.Join(own, "")
	if found := httpRefusal.FindStringSubmatch(git); found != nil && found[1] != "408" {
		return &NotPushed{Reason: strings.TrimSpace("HTTP " + found[1] + " " + reason)}
	}
	if strings.Contains(git, "Authentication failed") {
		return &NotPushed{Reason: strings.TrimSpace("GitLab does not accept the access token " + reason)}
	}
	return nil
}

func (w *Work) Conflicts(ctx context.Context, target Head, commit string) (files []string, err error) {
	if target.Commit == w.Base {
		return nil, nil
	}
	tree, err := w.BaseTree(ctx)
	if err != nil {
		return nil, err
	}
	nobody := Person{"merge", "merge@localhost"}
	base, err := w.make(ctx, tree, "", "base", nobody)
	if err != nil {
		return nil, err
	}
	theirs, err := w.make(ctx, target.Tree, base, "theirs", nobody)
	if err != nil {
		return nil, err
	}
	ours, err := w.make(ctx, commit+"^{tree}", base, "ours", nobody)
	if err != nil {
		return nil, err
	}
	var said, more capped
	cmd := bounded(ctx, w.Dir, "merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", theirs, ours)
	cmd.Stdout, cmd.Stderr = &said, &more
	err = cmd.Run()
	if err == nil {
		return nil, nil
	}
	if exit, ok := errors.AsType[*exec.ExitError](err); !ok || exit.ExitCode() != 1 {
		return nil, fmt.Errorf("whether the change conflicts is not known: %w: %s", err, tail(string(more.text)))
	}
	parts := bytes.Split(bytes.Trim(said.text, "\x00"), []byte{0})
	for _, name := range parts[1:] {
		files = append(files, string(name))
	}
	if more := len(files) - mostNamed; more > 0 {
		files = append(files[:mostNamed], fmt.Sprintf("and %d more", more))
	}
	return files, nil
}
