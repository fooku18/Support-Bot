package slackapi_test

import (
	"encoding/json"
	"strings"
	"testing"

	"lumi/internal/slackapi"
	"lumi/internal/spec"
)

func message(t *testing.T, raw string) slackapi.Message {
	t.Helper()
	var m slackapi.Message
	if err := json.Unmarshal([]byte(raw), &m); err != nil {
		t.Fatalf("%v: %s", err, raw)
	}
	return m
}

const personsBlocks = `[{"type":"rich_text","elements":[{"type":"rich_text_section","elements":[
	{"type":"text","text":"Deploy "},{"type":"text","text":"done","style":{"bold":true}},{"type":"text","text":" for "},{"type":"user","user_id":"U0123456789"},
	{"type":"text","text":" & "},{"type":"channel","channel_id":"C0123456789"},{"type":"text","text":": "},{"type":"emoji","name":"tada"}]}]}]`

const forward = `{"is_share":true,"is_msg_unfurl":true,"from_url":"https://example.slack.com/archives/C0123456789/p1700000000000100","author_id":"U0123456789","author_name":"Incident Bot",
	"text":"Replicas are lagging &amp; *main* is under load","fallback":"[Dec 14] Incident Bot: Replicas are lagging","footer":"Posted in #alerts",
	"message_blocks":[{"message":{"blocks":[{"type":"rich_text","elements":[{"type":"rich_text_section","elements":[
	{"type":"text","text":"Replicas are lagging & "},{"type":"text","text":"main"},{"type":"text","text":" is under load"}]}]}]}}]}`

func TestMessageIsReadAsAPersonSeesIt(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTX-5", "CTX-6")
	for name, c := range map[string]struct{ message, want string }{
		"alert in attachments": {`{"text":"","attachments":[{"fallback":"New alert","pretext":"New alert created","title":"#4711: High error rate","title_link":"https://example.com/alert/abc",
			"text":"Error rate is above 5%","fields":[{"title":"Priority","value":"P2"},{"title":"Source","value":"<https://example.com/app|app repository>"},{"title":"","value":"OK"}],"footer":"Alerting"}]}`,
			"New alert created\n#4711: High error rate (https://example.com/alert/abc)\nError rate is above 5%\nPriority: P2\nSource: <https://example.com/app|app repository>\nOK\nAlerting"},
		"attachment with nothing but a fallback": {`{"attachments":[{"fallback":"Only the fallback","color":"good"},{"fallback":"Hidden","text":"Body"}]}`, "Only the fallback\nBody"},
		"blocks inside an attachment":            {`{"attachments":[{"color":"red","blocks":[{"type":"section","text":{"type":"mrkdwn","text":"Disk full"}}]}]}`, "Disk full"},
		"every kind of block": {`{"text":"Pipeline failed","blocks":[
			{"type":"header","text":{"type":"plain_text","text":"Pipeline #991 failed"}},
			{"type":"section","text":{"type":"mrkdwn","text":"*Project:* <https://example.com/g/app|g/app>"},"fields":[{"type":"mrkdwn","text":"*Branch:* main"},{"type":"mrkdwn","text":"*Job:* test"}],"accessory":{"type":"button","text":{"type":"plain_text","text":"Open"}}},
			{"type":"divider"},
			{"type":"context","elements":[{"type":"image","alt_text":"avatar"},{"type":"mrkdwn","text":"Triggered by"},{"type":"plain_text","text":"a colleague"}]},
			{"type":"rich_text","elements":[
				{"type":"rich_text_section","elements":[{"type":"text","text":"Failing: "},{"type":"link","url":"https://example.com/jobs/5","text":"job 5"},{"type":"text","text":" cc "},{"type":"user","user_id":"U0123456789"},{"type":"usergroup","usergroup_id":"S0123456789"},{"type":"broadcast","range":"here"}]},
				{"type":"rich_text_list","style":"ordered","offset":2,"elements":[{"type":"rich_text_section","elements":[{"type":"text","text":"rerun"}]},{"type":"rich_text_section","elements":[{"type":"text","text":"bisect"}]}]},
				{"type":"rich_text_list","style":"bullet","indent":1,"elements":[{"type":"rich_text_section","elements":[{"type":"text","text":"inner"}]}]},
				{"type":"rich_text_quote","elements":[{"type":"text","text":"first\nsecond"}]},
				{"type":"rich_text_preformatted","elements":[{"type":"text","text":"npm test"}]}]},
			{"type":"table","rows":[[{"type":"raw_text","text":"a"},{"type":"rich_text","elements":[{"type":"rich_text_section","elements":[{"type":"text","text":"b"}]}]}],[{"type":"raw_text","text":"1"},{"type":"raw_text","text":"2"}]]},
			{"type":"data_visualization","title":"Requests per hour"},
			{"type":"image","alt_text":"error rate graph"},
			{"type":"actions","elements":[{"type":"button","text":{"type":"plain_text","text":"x"}}]}]}`,
			"Pipeline failed\nPipeline #991 failed\n*Project:* <https://example.com/g/app|g/app>\n*Branch:* main\n*Job:* test\nTriggered by a colleague\n" +
				"Failing: job 5 (https://example.com/jobs/5) cc <@U0123456789><!subteam^S0123456789><!here>\n3. rerun\n4. bisect\n  - inner\n> first\n> second\nnpm test\na | b\n1 | 2\n[Chart: Requests per hour]\nerror rate graph"},
		"a person's text and its blocks":            {`{"text":"Deploy *done* for <@U0123456789> &amp; <#C0123456789|ops>: :tada:","blocks":` + personsBlocks + `}`, "Deploy *done* for <@U0123456789> & <#C0123456789|ops>: :tada:"},
		"a block that repeats the text and one not": {`{"text":"Monitor recovered: latency","blocks":[{"type":"section","text":{"type":"mrkdwn","text":"Monitor recovered: latency"}},{"type":"section","text":{"type":"mrkdwn","text":"p95 under 800 ms"}}]}`, "Monitor recovered: latency\np95 under 800 ms"},
		"a short text inside a longer one":          {`{"text":"lookup failed","attachments":[{"fields":[{"title":"","value":"look"}]}]}`, "lookup failed\nlook"},
		"previews of links": {`{"text":"see <https://example.com/a|this article>","attachments":[{"from_url":"https://example.com/a","title":"Some article","text":"Preview"},{"is_msg_unfurl":true,"text":"Quoted"},{"is_app_unfurl":true,"text":"App"}]}`,
			"see <https://example.com/a|this article>"},
		"a forwarded message": {`{"text":"<@U0123456789> investigate","attachments":[` + forward + `]}`,
			"<@U0123456789> investigate\nForwarded message from Incident Bot (https://example.slack.com/archives/C0123456789/p1700000000000100):\nReplicas are lagging & *main* is under load\nPosted in #alerts"},
		"a forwarded message with only a fallback": {`{"attachments":[{"is_share":true,"author_id":"U0123456789","fallback":"CPU above 90%","footer":"Posted in #alerts"}]}`,
			"Forwarded message from <@U0123456789>:\nCPU above 90%\nPosted in #alerts"},
		"a forwarded message with only blocks": {`{"attachments":[{"is_share":true,"fallback":"P3","message_blocks":[{"message":{"blocks":[{"type":"header","text":{"type":"plain_text","text":"P3 incident"}}]}}]}]}`,
			"Forwarded message:\nP3 incident"},
		"escapes in a text":      {`{"text":"a &lt; b &amp;&amp; c &gt; d, literally &amp;lt;"}`, "a < b && c > d, literally &lt;"},
		"escapes in a rich text": {`{"blocks":[{"type":"rich_text","elements":[{"type":"rich_text_section","elements":[{"type":"text","text":"x &lt; y"}]}]}]}`, "x &lt; y"},
		"nothing":                {`{"text":"  ","attachments":"nope","blocks":[null,3,{"type":"section"},{"type":"rich_text","elements":7}]}`, ""},
	} {
		if got := message(t, c.message).Content(); got != c.want {
			t.Errorf("%s:\n%s\nwant:\n%s", name, got, c.want)
		}
	}
}

func TestOwnAnswerIsReadWithoutItsFooter(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTX-3")
	for name, c := range map[string]struct{ message, want string }{
		"rich text": {`{"text":"Fact: one Steps: • read","blocks":[{"type":"rich_text","elements":[{"type":"rich_text_section","elements":[{"type":"text","text":"Fact: one\nSteps:"}]},
			{"type":"rich_text_list","style":"bullet","elements":[{"type":"rich_text_section","elements":[{"type":"text","text":"read"}]}]}]},
			{"type":"context","elements":[{"type":"mrkdwn","text":"✅ Done · *Sonnet*"}]},{"type":"actions","elements":[{"type":"button","text":{"type":"plain_text","text":"Try again"}}]}]}`, "Fact: one\nSteps:\n- read"},
		"markdown":  {`{"text":"Line one Line two","blocks":[{"type":"markdown","text":"Line one\n\n- Line two"}]}`, "Line one\n\n- Line two"},
		"only text": {`{"text":"plain &lt;answer&gt;"}`, "plain <answer>"},
	} {
		if got := message(t, c.message).Answer(); got != c.want {
			t.Errorf("%s:\n%s\nwant:\n%s", name, got, c.want)
		}
	}
}

func TestLongTextIsCut(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTX-13")
	for name, text := range map[string]string{"one byte": strings.Repeat("x", 20_000), "two bytes": "y" + strings.Repeat("ä", 20_000)} {
		got := slackapi.Message{Text: text}.Content()
		body, marked := strings.CutSuffix(got, "\n[truncated]")
		if !marked || len(got) > 16<<10 || len(got) < 16<<10-2 || !strings.HasPrefix(text, body) {
			t.Errorf("%s: %d bytes, marked %v", name, len(got), marked)
		}
	}
	whole := strings.Repeat("ä", 8_000)
	if got := (slackapi.Message{Text: whole}).Content(); got != whole {
		t.Errorf("a text of %d bytes was cut to %d", len(whole), len(got))
	}
}
