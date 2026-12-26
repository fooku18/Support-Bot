package coding

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"net"
	"strings"
	"time"

	"lumi/internal/coding/box"
	"lumi/internal/sandbox"
)

const (
	unlisted     = "https://not-listed.invalid/"
	metadata     = "169.254.169.254:80"
	through      = "curl -sS -p -m 30 -o /dev/null -w 'the proxy says %%{http_connect}' %s"
	directly     = "timeout 5 bash -c %s && echo it answers"
	longestProbe = 5 * time.Minute
	longestEnd   = time.Minute
	refusedExit  = 1
	unknownExit  = 2
	silentExit   = 124
)

type Isolation struct {
	Allowed string
	Image   string
	Closed  []string
}

func (c Config) Isolated(ctx context.Context, i Isolation, say func(line string)) (err error) {
	left, err := c.Runtime.List(ctx)
	for _, name := range left {
		err = errors.Join(err, c.Runtime.Delete(ctx, name))
	}
	if err != nil {
		return err
	}
	name := "lumi-check-" + strings.ToLower(rand.Text()[:10])
	defer func() {
		ending, cancel := context.WithTimeout(context.WithoutCancel(ctx), longestEnd)
		defer cancel()
		if stays := c.Runtime.Delete(ending, name); stays != nil {
			err = errors.Join(err, fmt.Errorf("the sandbox %s is not removed: %w", name, stays))
		}
	}()
	if err := c.Runtime.Create(ctx, box.Spec{Name: name, Key: c.Key(name)}); err != nil {
		return fmt.Errorf("no sandbox can be made: %w", err)
	}
	client, reason, err := c.boot(ctx, name, c.Now().Add(longestBoot), nil)
	if err != nil {
		return err
	}
	if client == nil {
		return fmt.Errorf("the sandbox did not start: %s", reason)
	}
	say("ok    a sandbox starts")
	tried, failed := 0, 0
	try := func(about, text string, passes func(ended sandbox.Command) bool) {
		if err != nil {
			return
		}
		tried++
		var ended sandbox.Command
		if ended, err = probe(ctx, client, fmt.Sprintf("check:%d", tried), text); err != nil {
			err = fmt.Errorf("%s: %w", about, err)
		} else if passes(ended) {
			say("ok    " + about)
		} else {
			failed++
			say(fmt.Sprintf("FAIL  %s: exit %d, %s", about, ended.Exit, short(strings.Join(strings.Fields(string(ended.Output)), " "))))
		}
	}
	works := func(ended sandbox.Command) bool { return ended.Exit == 0 }
	shut := func(ended sandbox.Command) bool { return ended.Exit == refusedExit || ended.Exit == silentExit }
	says := func(status string) func(sandbox.Command) bool {
		return func(ended sandbox.Command) bool {
			return strings.Contains(string(ended.Output), "the proxy says "+status)
		}
	}
	allowed := "http://" + i.Allowed + "/"
	if strings.HasSuffix(i.Allowed, ":443") {
		allowed = "https://" + i.Allowed + "/"
	}
	try(i.Allowed+" answers through the proxy", fmt.Sprintf(through, quoted(allowed)), func(ended sandbox.Command) bool { return works(ended) && says("200")(ended) })
	try("the proxy refuses a host on no list", fmt.Sprintf(through, unlisted), says("403"))
	if i.Image != "" {
		try("the image "+i.Image+" can be pulled", "docker pull -q "+quoted(i.Image), works)
	}
	host, _, _ := strings.Cut(i.Allowed, ":")
	try("no lookup of "+host, "getent hosts "+quoted(host), func(ended sandbox.Command) bool { return ended.Exit == unknownExit })
	for _, at := range append([]string{i.Allowed, metadata}, i.Closed...) {
		about := "no direct way to " + at
		target, unknown := numeric(ctx, at)
		if unknown != nil {
			failed++
			say(fmt.Sprintf("FAIL  %s: the server does not find its address: %v", about, unknown))
			continue
		}
		try(about, fmt.Sprintf(directly, quoted("</dev/tcp/"+target)), shut)
	}
	if err == nil && failed > 0 {
		err = fmt.Errorf("the sandboxes are not as they must be; checks that failed: %d", failed)
	}
	return err
}

func quoted(word string) string { return "'" + strings.ReplaceAll(word, "'", `'\''`) + "'" }

func numeric(ctx context.Context, at string) (string, error) {
	host, port, err := net.SplitHostPort(at)
	if err != nil {
		return "", err
	}
	all, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
	if err != nil {
		return "", err
	}
	found := all[0]
	for _, one := range all {
		if one.Unmap().Is4() {
			found = one
			break
		}
	}
	return found.Unmap().String() + "/" + port, nil
}

func probe(ctx context.Context, client *sandbox.Client, id, text string) (sandbox.Command, error) {
	c, err := sandbox.Call[sandbox.Command](ctx, client, "start", sandbox.Start{ID: id, Text: text, Seconds: int(longestProbe.Seconds())})
	for err == nil && c.Running {
		c, err = sandbox.Call[sandbox.Command](ctx, client, "follow", sandbox.Follow{ID: id, Last: 2000, Wait: int(sandbox.LongestPoll.Seconds())})
	}
	return c, err
}
