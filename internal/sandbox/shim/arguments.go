package shim

import (
	"regexp"
	"slices"
	"strings"
)

var (
	globalValues  = []string{"--config", "-c", "--context", "-H", "--host", "-l", "--log-level", "--tlscacert", "--tlscert", "--tlskey"}
	composeValues = []string{"-f", "--file", "-p", "--project-name", "--profile", "--env-file", "--project-directory", "--progress", "--ansi", "--parallel"}
	runSwitches   = regexp.MustCompile(`^--(detach|interactive|tty|rm|init|privileged|publish-all|read-only|sig-proxy|oom-kill-disable|no-healthcheck|disable-content-trust|quiet|help|use-api-socket)$|^-[ditPq]+$`)
	ownNetwork    = regexp.MustCompile(`^--net(work)?(=|$)`)
	changing      = []string{"up", "run", "create", "build"}
)

func options(args []string, withValue []string) (own, rest []string) {
	i := 0
	for i < len(args) && strings.HasPrefix(args[i], "-") {
		if slices.Contains(withValue, args[i]) {
			i++
		}
		i++
	}
	i = min(i, len(args))
	return args[:i], args[i:]
}

type addition struct {
	container, build []string
}

func (a addition) apply(args []string) []string {
	own, rest := options(args, globalValues)
	at := len(own)
	word := func(i int) string {
		if i < len(rest) {
			return rest[i]
		}
		return ""
	}
	building := false
	switch first, second := word(0), word(1); {
	case first == "run" || first == "create":
		at++
	case first == "container" && (second == "run" || second == "create"):
		at += 2
	case first == "build":
		at, building = at+1, true
	case (first == "image" || first == "builder" || first == "buildx") && second == "build":
		at, building = at+2, true
	default:
		return args
	}
	extra := a.container
	if building {
		extra = a.build
	}
	if !namesNetwork(args[at:], building) {
		extra = append([]string{"--network", "host"}, extra...)
	}
	return slices.Concat(args[:at], extra, args[at:])
}

func namesNetwork(args []string, building bool) bool {
	for i := 0; i < len(args); i++ {
		a := args[i]
		switch {
		case ownNetwork.MatchString(a):
			return true
		case a == "--" || !building && !strings.HasPrefix(a, "-"):
			return false
		case building || runSwitches.MatchString(a) || strings.HasPrefix(a, "--") && strings.Contains(a, "="):
		case strings.HasPrefix(a, "--") || len(a) == 2:
			i++
		}
	}
	return false
}

type composing struct {
	global  []string
	options []string
	command string
	args    []string
}

func composeCall(args []string) (c composing, changes bool) {
	global, rest := options(args, globalValues)
	if len(rest) == 0 || rest[0] != "compose" {
		return c, false
	}
	own, rest := options(rest[1:], composeValues)
	if len(rest) == 0 || !slices.Contains(changing, rest[0]) || slices.Contains(rest, "--help") || slices.Contains(rest, "-h") {
		return c, false
	}
	return composing{global, own, rest[0], rest[1:]}, true
}

func (c composing) asking(what ...string) []string {
	return slices.Concat(c.global, []string{"compose"}, c.options, what)
}

func (c composing) resolved(project, file, dir string) []string {
	var kept []string
	for i := 0; i < len(c.options); i++ {
		o := c.options[i]
		name, _, joined := strings.Cut(o, "=")
		if slices.Contains([]string{"-f", "--file", "-p", "--project-name", "--project-directory", "--env-file"}, name) {
			if !joined {
				i++
			}
			continue
		}
		kept = append(kept, o)
	}
	return slices.Concat(c.global, []string{"compose"}, kept, []string{"-p", project, "--project-directory", dir, "-f", file, c.command}, c.args)
}

func (c composing) detached() bool {
	return c.command == "up" && slices.ContainsFunc(c.args, func(a string) bool { return a == "-d" || a == "--detach" || a == "--wait" })
}
