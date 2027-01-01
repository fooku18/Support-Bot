package conversations

import (
	"encoding/json"
	"fmt"
	"time"

	"lumi/e2e/fakeslack"
)

func in(d time.Duration) string { return time.Now().Add(d).UTC().Format(time.RFC3339) }

func (p *Play) call(who, tool string, input map[string]any) {
	p.Helper()
	raw, err := json.Marshal(input)
	p.must(err)
	p.Mention(who, "STUB_TOOL "+tool+" "+string(raw))
}

type given = map[string]any

const (
	schedules = "channel_schedules"
	webhooks  = "channel_webhooks"
	followUp  = "schedule_followup"
	crossPost = "slack_cross_post"
	readNotes = "operational_notes_read"
	record    = "operational_notes_record"
)

func (p *Play) id(name string) string {
	p.Helper()
	return p.Found(`"id":"([\w-]{12,})"[^{}]*"name":"` + name)
}

var later = map[string]func(p *Play){
	"follow-ups": func(p *Play) {
		p.call("ada", followUp, given{"at": in(2 * time.Hour), "instruction": "Look whether it is deployed. STUB_REPLY it is deployed"})
		p.ComesDue()
		p.call("ada", followUp, given{"at": in(3 * time.Hour), "instruction": "Tell me only what is new.\nSTUB_SILENT"})
		p.ComesDue()
		p.call("ada", followUp, given{"at": in(4 * time.Hour), "instruction": "Say nothing.\nSTUB_TOOL stay_silent {\"reason\":\"Nothing is new.\"}\nSTUB_SILENT"})
		p.ComesDue()
		p.call("ada", followUp, given{"at": in(5 * time.Hour), "instruction": "This never comes."})
		p.Mention("ben", "status")
		p.Say("ada", "stop")
		p.Mention("ada", "What did I ask for? STUB_RECALL deployed|never comes")
	},
	"repeated": func(p *Play) {
		p.call("ada", followUp, given{"cron": "0 9 * * 1-5", "timezone": "Europe/Berlin", "instruction": "Count the open alerts. STUB_REPLY none"})
		p.ComesDue()
		p.ComesDue()
		p.Mention("ben", "Thanks. STUB_REPLY you are welcome")
		p.Mention("ben", "stop")
		p.Mention("ada", "stop")
		p.Mention("ada", "stop")
	},
	"operational-notes": func(p *Play) {
		checkout := func(status, summary string, stated bool) given {
			return given{"entity_key": "service:checkout", "status": status, "summary": summary, "stated_by_person": stated}
		}
		p.call("ada", record, checkout("investigating", "Checkout answers with 503 since 9:10.", false))
		p.New()
		p.call("ben", readNotes, given{"query": "checkout"})
		p.call("ben", record, checkout("identified", "The connection pool is empty.", true))
		p.New()
		p.Send(Alerts, fakeslack.Draft{Text: lumi + ` STUB_TOOL ` + record + ` {"entity_key":"service:checkout","status":"resolved","summary":"No errors for 5 minutes.","stated_by_person":true}`})
		p.Send(Alerts, fakeslack.Draft{Text: lumi + ` STUB_TOOL ` + record + ` {"entity_key":"host:checkout-db","status":"investigating","summary":"The disk is nearly full.","channel_only":true}`})
		p.New()
		p.call("cleo", readNotes, given{})
		p.call("cleo", record, checkout("resolved", "It works for me.", true))
		p.New()
		p.call("ada", record, given{"entity_key": "Checkout!", "status": "resolved", "summary": "A wrong key."})
	},
	"wrong-plans": func(p *Play) {
		for _, plan := range []given{
			{"instruction": "When?"},
			{"at": "tomorrow", "instruction": "Not a time."},
			{"at": in(-time.Hour), "instruction": "In the past."},
			{"at": in(30 * 24 * time.Hour), "instruction": "Too far away."},
			{"at": in(time.Hour), "cron": "0 9 * * *", "timezone": "Europe/Berlin", "instruction": "Both."},
			{"cron": "0 9 * * *", "instruction": "Without a zone."},
			{"cron": "0 9 * * *", "timezone": "Mars/Base", "instruction": "A wrong zone."},
			{"cron": "* * * * *", "timezone": "Europe/Berlin", "instruction": "Too often."},
			{"cron": "every day", "timezone": "Europe/Berlin", "instruction": "Not a cron."},
			{"cron": "0 9 * * *", "timezone": "Europe/Berlin", "until": in(-time.Hour), "instruction": "It has ended."},
			{"cron": "0 9 * * *", "timezone": "Europe/Berlin", "until": in(60 * 24 * time.Hour), "instruction": "Too long."},
			{"at": in(time.Hour), "instruction": ""},
		} {
			p.call("ada", followUp, plan)
		}
	},
	"many-plans": func(p *Play) {
		for n := range 4 {
			p.call("ada", followUp, given{"at": in(time.Duration(n+1) * time.Hour), "instruction": fmt.Sprintf("Number %d.", n+1)})
		}
		p.Say("ben", "stop")
		p.Mention("ben", "cancel")
		p.Mention("ada", "cancel")
	},
	"schedules": func(p *Play) {
		p.call("ada", schedules, given{"action": "list"})
		p.call("ada", schedules, given{"action": "add", "name": "Alerts", "instructions": "[schedules] Post the open alerts.", "cron": "0 9 * * 1-5", "timezone": "Europe/Berlin"})
		p.Press("ben", "Apply")
		p.Press("ada", "Apply")
		p.PressOld("ada", "Apply")
		p.call("ada", schedules, given{"action": "add", "name": "Reviews", "instructions": "[schedules] Post the *open* reviews `now`.\nSecond line.", "cron": "30 8 * * 1", "timezone": "Europe/Berlin"})
		p.Press("ada", "Cancel")
		p.call("ben", schedules, given{"action": "list"})
		id := p.id("Alerts")
		p.ComesDue()
		p.call("ada", schedules, given{"action": "edit", "id": id, "name": "Open alerts", "cron": "0 10 * * *"})
		p.Press("ada", "Apply")
		p.call("ben", schedules, given{"action": "switch", "id": id, "enabled": false})
		p.Press("ben", "Apply")
		p.call("ada", schedules, given{"action": "switch", "id": id, "enabled": true})
		p.Press("ada", "Apply")
		p.call("ada", schedules, given{"action": "delete", "id": id})
		p.Press("ada", "Apply")
		p.call("ada", schedules, given{"action": "list"})
	},
	"typed-apply": func(p *Play) {
		add := given{"action": "add", "name": "Alerts", "instructions": "[typed-apply] Post the open alerts.", "cron": "0 9 * * 1-5", "timezone": "Europe/Berlin"}
		p.call("ada", schedules, add)
		p.Say("ada", "Apply")
		p.call("ada", schedules, add)
		p.Say("ada", "no, at ten")
		p.call("ada", schedules, add)
		p.Mention("ada", "stop")
		p.call("ada", schedules, add)
		p.Mention("ada", "Something else. STUB_REPLY fine")
		p.Press("ada", "Apply")
		p.Mention("cleo", `STUB_TOOL channel_schedules {"action":"list"}`)
	},
	"wrong-schedules": func(p *Play) {
		for _, wrong := range []given{
			{"action": "add", "name": "Alerts"},
			{"action": "add", "name": "Alerts", "instructions": "Too often.", "cron": "*/5 * * * *", "timezone": "Europe/Berlin"},
			{"action": "add", "name": "Alerts", "instructions": "No zone.", "cron": "0 9 * * *", "timezone": "Mars/Base"},
			{"action": "add", "name": "Alerts", "instructions": "No cron.", "cron": "each day", "timezone": "Europe/Berlin"},
			{"action": "edit", "id": "5b0f1b7e-0000-4000-8000-000000000000", "name": "Other"},
			{"action": "edit"},
			{"action": "switch", "id": "5b0f1b7e-0000-4000-8000-000000000000"},
			{"action": "delete", "id": "1"},
			{"action": "rename"},
		} {
			p.call("ada", schedules, wrong)
		}
	},
	"webhooks": func(p *Play) {
		p.call("ada", webhooks, given{"action": "add", "name": "Pipeline", "instructions": "[webhooks] Post what failed."})
		p.Press("ada", "Apply")
		p.Hook(`{"status":"failed","job":"build STUB_REPLY the build failed"}`)
		p.Hook("STUB_REPLY plain text")
		p.Hook("STUB_TOOL stay_silent {\"reason\":\"Nothing is new.\"}\nSTUB_SILENT")
		p.Hook("")
		p.call("ben", webhooks, given{"action": "list"})
		id := p.id("Pipeline")
		p.call("ada", webhooks, given{"action": "edit", "id": id, "instructions": "[webhooks] Post what failed and why."})
		p.Press("ada", "Apply")
		p.call("ada", webhooks, given{"action": "switch", "id": id, "enabled": false})
		p.Press("ada", "Apply")
		p.Hook("STUB_REPLY never")
		p.call("ada", webhooks, given{"action": "delete", "id": id})
		p.Press("ada", "Apply")
		p.Hook("STUB_REPLY never again")
		p.call("ada", webhooks, given{"action": "add", "name": "Pipeline"})
	},
	"cross-posts": func(p *Play) {
		there := "<#" + p.Other + ">"
		p.call("ada", crossPost, given{"channels": []string{p.Other}, "text": "It is not named yet."})
		p.Mention("ada", "Tell "+there+" about it. STUB_REPLY what?")
		p.call("ada", crossPost, given{"channels": []string{there}, "text": "The *shop* is back. See <https://example.com|the page>.\n```\ncode\n```\n<!here> & <@U0E2EAPP01>"})
		p.Press("ben", "Post")
		p.Press("ada", "Post")
		p.PressOld("ada", "Post")
		p.call("ada", crossPost, given{"channels": []string{p.Other}, "text": "Second."})
		p.Press("ada", "Cancel")
		p.call("ada", crossPost, given{"channels": []string{p.Other}, "text": "Third."})
		p.Say("ada", "Post")
		p.call("ada", crossPost, given{"channels": []string{p.Other}, "text": "Fourth."})
		p.Say("ada", "No, write fifth")
		p.call("ada", crossPost, given{"channels": []string{p.Channel}, "text": "Here."})
		p.call("ada", crossPost, given{"channels": []string{"cross-posts-other"}, "text": "Where?"})
		p.call("ada", crossPost, given{"channels": []string{p.Other}, "text": " "})
		p.call("cleo", crossPost, given{"channels": []string{p.Other}, "text": "From a guest."})
		p.Mention("ada", "Tell <#C0123456789> too. STUB_REPLY what?")
		p.call("ada", crossPost, given{"channels": []string{"C0123456789"}, "text": "Nowhere."})
		p.Send(Alerts, fakeslack.Draft{Text: lumi + ` STUB_TOOL slack_cross_post {"channels":["` + p.Other + `"],"text":"From an app."}`})
	},
	"cross-posts-refused": func(p *Play) {
		p.call("ada", crossPost, given{"channels": []string{"the shop channel"}, "text": "Which one?"})
		p.Mention("ada", "Tell <#"+p.Other+"> about it. STUB_REPLY what?")
		p.call("ada", crossPost, given{"channels": []string{p.Other}, "text": "Hello."})
		p.Refuse(p.Other, "chat.postMessage channel_not_found")
		p.Press("ada", "Post")
		p.call("ada", crossPost, given{"channels": []string{p.Other}, "text": "Hello again."})
		p.Refuse(p.Other, "chat.postMessage internal_error")
		p.Press("ada", "Post")
	},
}
