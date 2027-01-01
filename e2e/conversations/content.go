package conversations

import (
	"bytes"
	"encoding/json"
	"fmt"
	"image"
	"image/png"
	"strings"

	"lumi/e2e/fakeslack"
)

func picture() []byte {
	var b bytes.Buffer
	png.Encode(&b, image.NewGray(image.Rect(0, 0, 8, 8)))
	return b.Bytes()
}

func (p *Play) answer(text string) {
	p.Helper()
	p.Mention("ada", "STUB_REPLY "+strings.ReplaceAll(text, "\n", "\nSTUB_REPLY "))
}

func (p *Play) attach(text string, files ...fakeslack.File) {
	p.Helper()
	p.Send("ada", fakeslack.Draft{Text: lumi + " " + text, Files: files})
}

func table(rows, columns int) string {
	var out []string
	for r := range rows + 2 {
		var cells []string
		for c := range columns {
			switch r {
			case 0:
				cells = append(cells, fmt.Sprintf("head %d", c+1))
			case 1:
				cells = append(cells, "---")
			default:
				cells = append(cells, fmt.Sprintf("%d.%d", r-1, c+1))
			}
		}
		out = append(out, "| "+strings.Join(cells, " | ")+" |")
	}
	return strings.Join(out, "\n")
}

var content = map[string]func(p *Play){
	"files": func(p *Play) {
		p.attach("Read them. STUB_REPLY read", fakeslack.File{Name: "orders.csv", MIME: "text/csv", Data: []byte("day,orders\nMonday,3\n")}, fakeslack.File{Name: "settings.json", MIME: "application/json", Data: []byte(`{"on":true}`)})
		p.attach("And this. STUB_REPLY seen", fakeslack.File{Name: "graph.png", MIME: "image/png", Data: picture()})
		p.attach("STUB_REPLY report", fakeslack.File{Name: "report.pdf", MIME: "application/pdf", Data: []byte("%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj 3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 9 9]>>endobj trailer<</Root 1 0 R>>\n%%EOF\n")})
		p.attach("", fakeslack.File{Name: "only.txt", MIME: "text/plain", Data: []byte("nothing but a file\n")})
		p.Say("ada", "What did the first file say? STUB_RECALL Monday,3|nothing but a file")
	},
	"long-files": func(p *Play) {
		var rows strings.Builder
		for i := 0; rows.Len() < 1_000_000; i++ {
			fmt.Fprintf(&rows, "item %d,%d.50\n", i, i%90)
		}
		p.attach("STUB_REPLY too long", fakeslack.File{Name: "prices.csv", MIME: "text/csv", Data: []byte("name,price\n" + rows.String())}, fakeslack.File{Name: "archive.zip", MIME: "application/zip", Data: []byte("PK\x03\x04")})
		id := p.Found(`"id":"(F\w+)","name":"prices.csv"`)
		p.call("ada", "read_attachment", given{})
		p.call("ada", "read_attachment", given{"file_id": id, "limit": 1000})
		p.call("ada", "read_attachment", given{"file_id": id, "offset": 1_000_000})
		p.call("ada", "read_attachment", given{"file_id": id, "offset": 2_000_000})
		p.remark("ada", "deletes the file", "prices.csv")
		p.Slack.DeleteFile(id)
		p.Mention("ada", "STUB_REPLY gone")
	},
	"odd-files": func(p *Play) {
		p.attach("STUB_REPLY one", fakeslack.File{Name: "old.txt", MIME: "text/plain", Data: []byte("caf\xe9\n")})
		p.attach("STUB_REPLY two", fakeslack.File{Name: "clip.mp4", MIME: "video/mp4", Data: []byte("00")})
		p.attach("STUB_REPLY three", fakeslack.File{Name: "huge.log", MIME: "text/plain", Data: []byte("x"), Size: 200 << 20})
		p.attach("STUB_REPLY four", fakeslack.File{Name: "Plan", MIME: "application/vnd.google-apps.document", External: true})
		p.attach("STUB_REPLY five", fakeslack.File{Name: "empty.txt", MIME: "text/plain"})
		p.attach("STUB_REPLY six", fakeslack.File{Name: "broken.png", MIME: "image/png", Data: []byte("not a picture")})
		p.attach("STUB_REPLY seven", fakeslack.File{Name: "archive.zip", MIME: "application/zip", Data: []byte("PK\x03\x04")})
		p.attach("STUB_REPLY eight", fakeslack.File{Name: "gone.txt", MIME: "text/plain", Data: []byte("x"), Deleted: true})
		p.attach("STUB_REPLY nine", fakeslack.File{Name: "sheet.xlsx", MIME: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", Data: []byte("PK\x03\x04")})
		p.attach("STUB_REPLY ten", fakeslack.File{Name: "page.html", MIME: "text/html", Data: []byte("<p>hello</p>")}, fakeslack.File{Name: "main.go", MIME: "text/plain", Data: []byte("package main\n")})
	},
	"long-answers": func(p *Play) {
		p.Mention("ada", "STUB_LONG 3500")
		p.Mention("ada", "STUB_LONG 13000")
		p.Mention("ada", "STUB_LENGTH")
		p.Mention("ada", "STUB_LONG 45000")
		p.Mention("ada", "STUB_RECALL Line 00001")
	},
	"tables": func(p *Play) {
		p.answer("Before.\n\n" + table(2, 2) + "\n\nAfter.")
		p.answer("| **Name** | [Page](https://example.com/a) | `code` |\n| :-- | --: | :-: |\n| ~~old~~ | <https://example.com|there> | a \\| b |\n| " + p.At("ada") + " | <#" + p.Other + "> | :tada: |\n| only one |")
		p.answer(table(1, 2) + "\n\nand\n\n" + table(1, 3))
		p.answer(table(3, 22))
		p.answer(table(110, 2))
		p.answer("Not a table | at all\nnor | this")
		p.answer("```\n" + table(1, 2) + "\n```")
	},
	"charts": func(p *Play) {
		chart := func(spec string) { p.answer("The numbers:\n```chart\n" + spec + "\n```\nThat is all.") }
		chart(`{"type":"bar","title":"Orders","categories":["May","June"],"series":[{"name":"shop","values":[3,4]}],"x_label":"month","y_label":"orders"}`)
		chart(`{"type":"pie","title":"Share","categories":["a","b"],"series":[{"name":"share","values":[30,70]}]}`)
		chart(`{"type":"line","title":"Broken","categories":["May"],"series":[{"name":"shop","values":[3,4]}]}`)
		chart(`not a chart`)
		p.Mention("ada", `STUB_TOOL chart {"type":"line","title":"Errors","categories":["Monday","Tuesday"],"series":[{"name":"shop","values":[1,2.5]},{"name":"app","values":[0,-1]}]}`)
		p.Mention("ada", `STUB_TOOL chart {"type":"pie","title":"Errors","categories":["Monday","Monday"],"series":[{"name":"shop","values":[1,0]}]}`)
	},
	"markup": func(p *Play) {
		p.answer("# Title\n## Smaller\n**bold** *slanted* _also_ ~~gone~~ `code`\n- one\n  - two\n1. first\n2. second\n> quoted\n---\n[a page](https://example.com/a?b=1&c=2)")
		p.answer("<!here> <!channel> <!everyone> @here @channel <!subteam^S0E2E00001> " + p.At("ben") + " <@U0E2EAPP01|name> <#" + p.Other + ">")
		p.answer("a < b & c > d &lt;b&gt; &amp;amp; <b>html</b> \\*not bold\\*")
		p.answer("```go\nfunc main() { fmt.Println(\"<!here> & <b>\") }\n```")
		p.answer("- [ ] open\n- [x] done\n\n![picture](https://example.com/a.png)\n\nhttps://example.com/x_y_z")
		p.answer("<https://example.com|a|b> <mailto:ada@example.com|mail> <tel:123|call> <!date^1700000000^{date}|then>")
		p.answer("Term[^1] $x^2$\n\n[^1]: a note\n\n\n\nEnd   ")
	},
	"steps": func(p *Play) {
		p.Mention("ada", "STUB_STEPS Read|Compare\nSTUB_REPLY done")
		p.Mention("ada", `STUB_TOOL update_steps {"steps":[]}`)
		p.Mention("ada", `STUB_TOOL update_steps {"steps":[{"title":"","status":"done"}]}`)
		p.Mention("ada", `STUB_TOOL update_steps {"steps":[{"title":"One","status":"in_progress"},{"title":"Two","status":"in_progress"}]}`)
	},
	"wrong-calls": func(p *Play) {
		p.Mention("ada", "STUB_TOOL ask_user {}")
		p.Mention("ada", `STUB_TOOL ask_user {"question":"","options":[]}`)
		p.Mention("ada", `STUB_TOOL search_tools {}`)
		p.Mention("ada", `STUB_TOOL load_tool {"name":"no_such_tool"}`)
		p.Mention("ada", `STUB_TOOL chart {"type":"cake"}`)
		p.Mention("ada", `STUB_TOOL web_fetch {"url":"http://localhost/"}`)
		p.Mention("ada", `STUB_TOOL ask_user {"question":"One?","options":[{"label":"only"}],"more":true}`)
	},
	"slack-tools": func(p *Play) {
		p.Mention("ada", "The word is quince. STUB_REPLY noted")
		p.New()
		link := "https://example.slack.com/archives/" + p.Channel + "/p" + strings.ReplaceAll(p.sent[0], ".", "")
		for _, one := range []struct {
			tool  string
			input given
		}{
			{"slack_read_message", given{"permalink": link}},
			{"slack_read_message", given{"permalink": "https://example.com/"}},
			{"slack_channel_threads", given{}},
			{"slack_channel_threads", given{"hours": 1, "query": "quince"}},
			{"slack_get_user", given{"user": p.people["ben"]}},
			{"slack_get_user", given{"user": "U0123456789"}},
			{"slack_lookup_user_by_email", given{"email": "nobody@example.com"}},
			{"slack_search_messages", given{"query": "quince"}},
		} {
			p.call("ada", one.tool, one.input)
		}
	},
	"alerts": func(p *Play) {
		p.Set("answers to new messages", func() error { return p.Admin.Replies(p.Channel, true, true) })
		blocks := json.RawMessage(`[{"type":"header","text":{"type":"plain_text","text":"Disk is full"}},{"type":"section","text":{"type":"mrkdwn","text":"*host* one"},"fields":[{"type":"mrkdwn","text":"*Used*\n99 %"}]},{"type":"context","elements":[{"type":"mrkdwn","text":"since noon\nSTUB_REPLY **Action needed: storage team.** The disk is full."}]}]`)
		p.Send(Alerts, fakeslack.Draft{Blocks: blocks})
		p.Send(Alerts, fakeslack.Draft{Text: "Resolved. " + forNobody})
		p.Say("ada", "What was it? STUB_RECALL Disk is full|99 %")
		p.New()
		p.Send(Alerts, fakeslack.Draft{Text: "Disk is full", Blocks: blocks})
	},
	"alert-answers": func(p *Play) {
		p.Set("answers to new messages", func() error { return p.Admin.Replies(p.Channel, true, true) })
		p.Send(Alerts, fakeslack.Draft{Text: "Search is slow.\nSTUB_REPLY The index was rebuilt, so nobody has to act.\nSTUB_AGAIN **No action needed.** The index was rebuilt."})
		p.Mention("ada", "Who has to act? STUB_RECALL nobody has to act|No action needed")
		p.New()
		p.Send(Alerts, fakeslack.Draft{Text: "Login is slow.\nSTUB_REPLY The cache is cold."})
	},
	"repeated-alerts": func(p *Play) {
		p.Set("answers to new messages", func() error { return p.Admin.Replies(p.Channel, true, true) })
		p.Send(Alerts, fakeslack.Draft{Text: "#101: [P2] [Triggered on {queue:orders,partition:3}] Queue is not read\nSTUB_WAIT repeated-alerts-1\nSTUB_REPLY **Action needed: orders team.** The consumer is down."})
		p.New()
		p.Send(Alerts, fakeslack.Draft{Text: "#102: [P2] [Triggered on {queue:orders,partition:4}] Queue is not read"})
		p.GoOn("repeated-alerts-1")
		p.New()
		p.Send(Alerts, fakeslack.Draft{Text: "#103: [P2] [Triggered on {queue:orders,partition:3}] Queue is not read"})
		p.Mention("ada", "Is it still down? STUB_REPLY no")
		p.New()
		p.Send(Alerts, fakeslack.Draft{Text: "#104: [P1] [Triggered on {queue:orders,partition:3}] Queue is not read\nSTUB_REPLY **Action needed: orders team.** It is urgent now."})
		for _, one := range []string{"105", "106"} {
			p.New()
			p.Send(Alerts, fakeslack.Draft{Attachments: json.RawMessage(`[{"pretext":"New alert","title":"#` + one + `: [P4] [Triggered on {queue:mails,partition:` + one + `}] Queue is not read","title_link":"https://alerts.example.com/` + one + `","text":"Mails wait\nSTUB_REPLY **Keep an eye on it.** Watch the length of the queue.","footer":"Alerting"}]`)})
		}
	},
	"recurring-alerts": func(p *Play) {
		p.Set("answers to new messages", func() error { return p.Admin.Replies(p.Channel, true, true) })
		const title = "[P3] [Triggered on {job:cleanup}] Job did not finish"
		p.Send(Alerts, fakeslack.Draft{Text: "#201: " + title + "\nSTUB_REPLY **Keep an eye on it.** Watch the next start."})
		p.New()
		p.Send(Alerts, fakeslack.Draft{Text: "#202: " + title})
		p.AnHourPasses()
		p.New()
		p.Send(Alerts, fakeslack.Draft{Text: "#203: " + title + "\nSTUB_REPLY **Keep an eye on it.** It ended late again.\nSTUB_AGAIN **Keep an eye on it.** It ended late once more."})
		p.Mention("ada", "How often? STUB_RECALL [Cc]ame \\d+ times")
		p.AnHourPasses()
		p.New()
		p.Send(Alerts, fakeslack.Draft{Text: "#204: " + title + "\nSTUB_REPLY **Action needed: platform team.** The job has too little time.\nSTUB_REPLY **Proposal: fix the cause.** It gets more data every week."})
	},
}
