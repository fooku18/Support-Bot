package slackapi

import (
	"net/url"
	"regexp"
	"strings"
)

type Link struct {
	Host, Channel, TS, Thread string
}

const longestLink = 512

var (
	labeled     = regexp.MustCompile(`^<([^<>|]+)(?:\|[^<>]*)?>$`)
	messagePath = regexp.MustCompile(`^/archives/([CG][A-Z0-9]{1,31})/p([0-9]{10})([0-9]{6})/?$`)
	timestamp   = regexp.MustCompile(`^[0-9]{10}\.[0-9]{6}$`)
)

func ParseLink(text string) (Link, bool) {
	text = strings.TrimSpace(text)
	if m := labeled.FindStringSubmatch(text); m != nil {
		text = m[1]
	}
	u, ok := onSlack(strings.ReplaceAll(text, "&amp;", "&"))
	if !ok {
		return Link{}, false
	}
	path, query := messagePath.FindStringSubmatch(u.Path), u.Query()
	if path == nil || query.Has("cid") && query.Get("cid") != path[1] || query.Has("thread_ts") && !timestamp.MatchString(query.Get("thread_ts")) {
		return Link{}, false
	}
	return Link{u.Host, path[1], path[2] + "." + path[3], query.Get("thread_ts")}, true
}

func onSlack(text string) (*url.URL, bool) {
	u, err := url.Parse(text)
	return u, err == nil && len(text) <= longestLink && u.Scheme == "https" && u.User == nil && u.Port() == "" && strings.HasSuffix(u.Hostname(), ".slack.com")
}

func (l Link) ID() string { return "p" + strings.ReplaceAll(l.TS, ".", "") }

func (l Link) String() string {
	link := "https://" + l.Host + "/archives/" + l.Channel + "/" + l.ID()
	if l.Thread != "" && l.Thread != l.TS {
		link += "?thread_ts=" + l.Thread + "&cid=" + l.Channel
	}
	return link
}
