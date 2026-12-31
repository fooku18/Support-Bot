package bot

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"lumi/internal/slackapi"
	"lumi/internal/spec"
)

const (
	appLine   = "*Sent using* <@U0E2EAPP01|App>"
	forwarded = `[{"is_share":true,"author_name":"A colleague","text":"The build is red"}]`
	attached  = `[{"text":"The build is red"}]`
)

func readReply(text, blocks, attachments string) message {
	return read(delivery{TeamID: "T0123456789", Event: event{Channel: "C0123456789", Message: slackapi.Message{
		Type: "message", User: "U0123456789", TS: "2.0", ThreadTS: "1.0", Text: text, Blocks: json.RawMessage(blocks), Attachments: json.RawMessage(attachments),
	}}}, "reply:T0123456789:C0123456789:2.0", "U0E2EBOT01")
}

func blockOf(kind, words string, more ...string) string {
	quoted, _ := json.Marshal(words)
	block := map[string]string{
		"rich_text": `{"type":"rich_text","elements":[{"type":"rich_text_section","elements":[{"type":"text","text":%s}]}]}`,
		"section":   `{"type":"section","text":{"type":"mrkdwn","text":%s}}`,
		"markdown":  `{"type":"markdown","text":%s}`,
	}[kind]
	return "[" + strings.Join(append([]string{fmt.Sprintf(block, quoted)}, more...), ",") + "]"
}

func TestWordsPostedThroughAnApp(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTL-1")
	const line = `{"type":"context","elements":[{"type":"mrkdwn","text":"` + appLine + `"}]}`
	for _, word := range []string{"status", "cancel", "stop", "continue", "retry", "try again"} {
		for _, mention := range []string{"", "<@U0E2EBOT01> "} {
			said := mention + word
			layouts := map[string][2]string{
				"only a text":  {said + " " + appLine, ""},
				"only a block": {"", blockOf("rich_text", said)},
			}
			for _, kind := range []string{"rich_text", "section", "markdown"} {
				layouts[kind] = [2]string{said + " " + appLine, blockOf(kind, said)}
				layouts[kind+" below a line break"] = [2]string{said + "\n" + appLine, blockOf(kind, said)}
				layouts[kind+" and a context"] = [2]string{said + " " + appLine, blockOf(kind, said, line)}
				layouts[kind+" without the mention"] = [2]string{said + " " + appLine, blockOf(kind, word)}
				layouts[kind+" with the line"] = [2]string{said + " " + appLine, blockOf(kind, said+"\n*Sent using* <@U0E2EAPP01>")}
			}
			for name, l := range layouts {
				if m := readReply(l[0], l[1], ""); m.control != word || m.text != word {
					t.Errorf("%q, %s: control %q of the text %q", said, name, m.control, m.text)
				}
			}
		}
	}
	for name, c := range map[string]struct{ said, attachments, text, control, argument string }{
		"more than the word":              {"cancel the second point", "", "cancel the second point", "", ""},
		"a forwarded message":             {"cancel", forwarded, "cancel\nForwarded message from A colleague:\nThe build is red", "", ""},
		"an attachment":                   {"cancel", attached, "cancel\nThe build is red", "", ""},
		"an answer":                       {"continue staging", "", "continue staging", controlAnswer, "staging"},
		"an answer or addition":           {"staging", "", "staging", "", ""},
		"a word and the bot":              {"stop sent using <@U0E2EBOT01>", "", "stop sent using", "", ""},
		"a correction that names the bot": {"count the messages sent using <@U0E2EBOT01>", "", "count the messages sent using", "", ""},
		"an answer that names the bot":    {"sent using <@U0E2EBOT01>", "", "sent using", "", ""},
		"only a sign":                     {"<@U0E2EBOT01> ?", "", "?", "", ""},
		"only an emoji":                   {"<@U0E2EBOT01> 👍", "", "👍", "", ""},
		"signs that Slack escapes":        {"<@U0E2EBOT01> &gt;=", "", ">=", "", ""},
		"a sign above a forward":          {"<@U0E2EBOT01> ?", forwarded, "?\nForwarded message from A colleague:\nThe build is red", "", ""},
		"only the mention":                {"<@U0E2EBOT01>", "", "", "", ""},
		"a short repeated part":           {"<@U0E2EBOT01> stop the job now", `[{"text":"<@U0E2EBOT01> stop the job"}]`, "stop the job now", "", ""},
	} {
		for by, m := range map[string]message{
			"a person": readReply(c.said, blockOf("section", c.said), c.attachments),
			"an app":   readReply(c.said+" "+appLine, blockOf("section", c.said), c.attachments),
		} {
			if m.text != c.text || m.control != c.control || m.argument != c.argument {
				t.Errorf("%s by %s: control %q with %q of the text %q", name, by, m.control, m.argument, m.text)
			}
		}
	}
	if m := readReply("? "+appLine, "", ""); m.text != "?" {
		t.Errorf("a sign through an app: %q", m.text)
	}
}

func TestANewRequestKeepsTheWholeMessage(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "CTX-5")
	for name, c := range map[string]struct{ attachments, want string }{
		"text and block":      {"", "cancel " + appLine + "\ncancel"},
		"a forwarded message": {forwarded, "cancel " + appLine + "\nForwarded message from A colleague:\nThe build is red\ncancel"},
	} {
		if m := readReply("cancel "+appLine, blockOf("rich_text", "cancel"), c.attachments); m.raw != c.want {
			t.Errorf("%s: %q", name, m.raw)
		}
	}
}
