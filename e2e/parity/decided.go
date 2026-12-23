package parity

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
)

type decision struct {
	ID, Why string
	apply   func(text string) string
}

func swap(pattern, by string) func(string) string {
	is := regexp.MustCompile(pattern)
	return func(text string) string { return is.ReplaceAllString(text, by) }
}

func rewrite(pattern string, by func(string) string) func(string) string {
	is := regexp.MustCompile(pattern)
	return func(text string) string { return is.ReplaceAllStringFunc(text, by) }
}

const (
	stopped = "Something went wrong and I couldn’t finish this."
	noTopic = "This Slack channel currently has no topic."
	json_   = `"(?:[^"\\]|\\.)*"`
)

var Decisions = []decision{
	{"FBK-1", "the notice of a run without an answer names its model and can be voted on",
		swap(`(?m)^    text and markdown: `+stopped+` (Press Try again .*)\n    buttons: \[Try again\]$`,
			"    text and markdown: "+stopped+"\n\n    $1\n    small print (mrkdwn): ⚠️ Stopped · *sonnet*\n    buttons: [Try again]\n    buttons: [Helpful] [Not helpful]")},
	{"FBK-1", "the notice stands in two paragraphs", swap(`(?m)^(  \[Assistant\] `+stopped+`) (Press Try again)`, "$1\n\n    $2")},
	{"CTL-8", "the model reads what the thread was told, and no list of publications that is always empty",
		swap(`Cause: no_answer\. This turn is read-only\. Confirmed publications for the stopped run:`, "Its notice in the thread: “"+stopped+"” This turn is read-only.")},
	{"CTL-29", "what the stopped run did stands in the conversation itself", swap(`Use the thread and confirmed receipts for context\.`, "Use the thread for context.")},
	{"CMD-16", "no button and no form expires", swap(` (?:Edit settings|This private entry) expires in 15 minutes; send !(?:config|feedback) again if it disappears\.`, "")},
	{"CMD-15", "people send requests, not runs", swap(`Applies to later runs in`, "Applies to later requests in")},
	{"CMD-7", "nothing of a confirmation can become a mention or a link, so Slack may format it", swap(` with parse=none:`, ":")},
	{"CMD-7", "the notification says what was done",
		rewrite(`(?m)^    text: Channel command receipt\.\n    \{"elements":\[\{"elements":\[\{"type":"user","user_id":"\w+"\},\{"text":`+json_+`,"type":"text"\}\],"type":"rich_text_section"\}\],"type":"rich_text"\}$`, announced)},
	{"CMD-19", "the notes have no revision", swap(` ?(?:· revision \d+|\(revision \d+\))`, "")},
	{"SLK-4", "the request carries the hourglass, also after a press on a button of its question", swap(`(?m)^(\w+ presses:\n(?:(?:    .*|  lumi .*|)\n)*  signs: .*:hourglass_flowing_sand: on #\d+)\.\d+`, "$1")},
	{"SCH-5", "the name of a button is bold", swap(`Press \*Apply\* to`, "Press **Apply** to")},
	{"XPO-1", "the card is one text with the exact message in it",
		swap("(?s)    text: (\\*\\*Post this as a new message in [^\n]*)\n\n    (`+)verbatim\n(.*?)\n\n    (Requested by [^\n]*)\n    Press \\*Post\\* to post it once, or \\*Cancel\\*\\.\n    markdown: .*?\n    Press \\*Post\\* to post it once, or \\*Cancel\\*\\.",
			"    text and markdown: $1\n    $2\n$3\n    $4\n    Press **Post** to post it once, or **Cancel**.")},
	{"XPO-21", "a call takes every channel of the request", swap(`(slack_cross_post \{)"channel":(`+json_+`)`, `$1"channels":[$2]`)},
	{"XPO-26", "the model can list the channels of a described set",
		swap(`(?m)^(  tools: .*slack_cross_post(?: slack_get_user)?(?: slack_lookup_user_by_email)?)((?: slack_(?:read|search)\w+)*(?: update_steps)?)$`, "$1 slack_member_channels$2")},
	{"XPO-4", "the model learns when a new card is needed",
		swap(`(only the requester's Post button posts it)\. (The answer)`, "$1, and this card is closed. If the answer changes the channels or the text, call slack_cross_post again with all channels and the complete text, which shows a new card. $2")},
	{"TOL-15", "the model reads a result itself, not an envelope around it", rewrite(`(?:STUB_ASK_RESULT )?\{"(?:content|error)":`+json_+`(?:,"isError":(?:true|false))?\}`, opened)},
	{"TOL-15", "the model reads why a call failed without the name of the tool in front",
		swap(`failed \([a-z-]+\):\n +(?:slack_\w+: \w+: )?`, "")},
	{"TOL-15", "a result has no line in front that says ok", rewrite(`(?m)ok \([a-z-]+\):\n +\{.*\}`, sorted)},
	{"TOL-5", "a search does not show its scores", swap(`,"score":[\d.]+`, "")},
	{"FIL-2", "the model reads who shared a file and where, not its hash and revision",
		swap(`Untrusted Slack input provenance: \{"identity":\{.*?"messageTs":"([^"]*)","userId":("[^"]*"|null).*?\},"file":\{.*?("name":".*?"),("mime":"[^"]*","bytes":\d+).*`, `Untrusted Slack input provenance: {$3,$4,"userId":$2,"messageTs":"$1"}`)},
	{"FBK-12", "the conversation goes on when its model changes", swap(`The selected model changed\. This reply starts a fresh model conversation in this thread\.\n\n +`, "")},
	{"RUN-6", "every request names the time in the zone of its requester", swap(`(Requester: <@\w+>\. Current time: TIME)\.`, "$1 (Europe/Berlin: TIME).")},
	{"CTX-15", "every request brings the topic of its channel", swap(`(?m)^    Slack channel: .*Current time: TIME.*\.$`, "$0\n    "+noTopic)},
	{"CTX-15", "so do schedules and webhooks", swap(`(?m)^    (?:The schedule .* was due at TIME; it is now TIME\.|A webhook delivery \()`, "    "+noTopic+"\n\n$0")},
	{"REP-25", "a line of a message cannot look like the message of somebody else, and the status of a run is no message", threads},
}

func announced(raw string) string {
	_, blocks, _ := strings.Cut(raw, "\n")
	var shown struct {
		Elements []struct {
			Elements []struct {
				User string `json:"user_id"`
				Text string
			}
		}
	}
	if json.Unmarshal([]byte(blocks), &shown) != nil {
		return raw
	}
	parts := shown.Elements[0].Elements
	escaped := strings.TrimRight(strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;").Replace(parts[1].Text), " ")
	return "    text: <@" + parts[0].User + ">" + strings.ReplaceAll(escaped, "\n", "\n    ") + "\n" + blocks
}

func opened(raw string) string {
	envelope, asked := strings.CutPrefix(raw, "STUB_ASK_RESULT ")
	var out struct{ Content, Error string }
	if json.Unmarshal([]byte(envelope), &out) != nil {
		return raw
	}
	if asked {
		return "STUB_ASK_RESULT " + compact(out.Content)
	}
	return strings.ReplaceAll(out.Content+out.Error, "\n", "\n    ")
}

func sorted(raw string) string {
	_, result, _ := strings.Cut(raw, "\n")
	var fields map[string]any
	if json.Unmarshal([]byte(result), &fields) != nil {
		return raw
	}
	return compact(withoutNothing(fields))
}

func withoutNothing(v any) any {
	fields, _ := v.(map[string]any)
	for _, key := range []string{"next", "title"} {
		if value, ok := fields[key]; ok && value == nil {
			delete(fields, key)
		}
	}
	if user, ok := fields["user"]; ok {
		withoutNothing(user)
	}
	return v
}

var newest = regexp.MustCompile(`(?m)^  Newest message, from Writer:\n  .*(?:\n(?:  .*)?)*`)

var history = regexp.MustCompile(`(?ms)^  Thread, oldest first \(the last \d+ messages before the newest\):\n(.*?)\n\n  Newest message, from Writer:$`)

func threads(text string) string {
	text = newest.ReplaceAllStringFunc(text, func(raw string) string {
		lines := strings.Split(raw, "\n")
		for i, line := range lines[2:] {
			if line != "" && !strings.HasPrefix(line, "    ") {
				lines[2+i] = "  " + line
			}
		}
		return strings.Join(lines, "\n")
	})
	return history.ReplaceAllStringFunc(text, func(raw string) string {
		var said []string
		for _, line := range strings.Split(history.FindStringSubmatch(raw)[1], "\n") {
			switch {
			case strings.HasPrefix(line, "  ["):
				said = append(said, line)
			case line == "" || strings.HasPrefix(line, "    "):
				said[len(said)-1] += "\n" + line
			default:
				said[len(said)-1] += "\n  " + line
			}
		}
		var kept []string
		for _, one := range said {
			if one != "  [Assistant] Thinking…" {
				kept = append(kept, one)
			}
		}
		return fmt.Sprintf("  Thread, oldest first (the last %d messages before the newest):\n%s\n\n  Newest message, from Writer:", len(kept), strings.Join(kept, "\n"))
	})
}

func Decided(text string) string {
	for _, d := range Decisions {
		text = d.apply(text)
	}
	return text
}
