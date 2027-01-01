package conversations

import (
	"encoding/json"
	"maps"

	"lumi/e2e/fakeslack"
)

const (
	Public  = "https://settings.example.com"
	Catalog = `[{"key":"sonnet","route":"anthropic","model":"claude-sonnet-5-5","webSearch":true},{"key":"opus","route":"anthropic","model":"claude-opus-5-5","webSearch":true}]`
	Ladder  = `{"claude":["sonnet","opus"]}`

	forNobody = "(for nobody)"
	noVerdict = "(no verdict)"
	lumi      = "<@" + fakeslack.BotUser + ">"
)

func all() map[string]func(p *Play) {
	out := map[string]func(p *Play){}
	for _, some := range []map[string]func(p *Play){talk, changes, steering, commands, later, content, direct} {
		maps.Copy(out, some)
	}
	return out
}

var startsOff = map[string]bool{"invited": true}

var talk = map[string]func(p *Play){
	"prompt": func(p *Play) {
		p.Prompts = true
		p.Set("the MCP server Handbook with a guide", func() error {
			return p.Admin.Guide(p.Channel, "Handbook", "# How to read the handbook\n\n- Search first, then read one page.\n- Pages of <2025 are out of date.\n\nNever quote a page in full.")
		})
		p.Mention("ada", "STUB_REPLY hello")
		p.Say("ada", "And tomorrow? STUB_REPLY rain")
		p.call("ada", "slack_get_user", given{"user": p.people["ben"]})
		p.call("ada", "slack_channel_threads", given{"query": "nothing like this"})
		p.call("ada", "chart", given{"type": "bar", "title": "One", "categories": []string{"a"}, "series": []given{{"name": "b", "values": []int{1}}}})
		p.Say("ben", "I am here too. "+forNobody)
		p.Mention("ada", "Who is here? STUB_RECALL here too")
		p.New()
		p.Say("ben", "Another thread. "+forNobody)
		p.Mention("ada", "What is this? STUB_RECALL Another thread")
	},
	"results": func(p *Play) {
		p.Mention("ada", "Show cents.\nSTUB_WAIT results-1\nSTUB_REPLY I changed the prices, and this report repeats the merge request.")
		p.Set("a merge request of the request that works", func() error { return p.Publish(p.Channel) })
		p.GoOn("results-1")
		p.Press("ben", "Ready for review")
		p.Mention("ada", "Thanks! STUB_REPLY You are welcome.")
		p.Mention("ada", "Round up.\nSTUB_WAIT results-2\nSTUB_REPLY I round up now.")
		p.Set("another publication of the request that works", func() error { return p.Publish(p.Channel) })
		p.GoOn("results-2")
		p.Folds(1)
		p.Press("ben", "Details")
	},
	"replies": func(p *Play) {
		p.Mention("ada", "How many orders today? STUB_REPLY 42")
		p.Say("ada", "And yesterday? STUB_REPLY 41")
		p.Say("ben", "Is that with returns? STUB_REPLY without")
		p.Say("ben", "ada, shall we have lunch? "+forNobody)
		p.Say("ada", "Thanks! "+forNobody)
		p.Say("ada", "The day before? "+noVerdict)
		p.Mention("ben", "STUB_RECALL lunch|day before")
	},
	"replies-off": func(p *Play) {
		p.Mention("ada", "How many orders today? STUB_REPLY 42")
		p.Set("no replies without a mention", func() error { return p.Admin.Replies(p.Channel, false, false) })
		p.Say("ada", "And the day before yesterday? STUB_REPLY never")
		p.Say("ada", "stop")
		p.Mention("ada", "STUB_ASK Which day?")
		p.Say("ada", "Monday")
		p.Mention("ada", "STUB_RECALL yesterday")
	},
	"new-messages": func(p *Play) {
		p.Set("answers to new messages", func() error { return p.Admin.Replies(p.Channel, true, true) })
		p.Say("ada", "Does anybody know the build server? STUB_REPLY it is build.example.com")
		p.New()
		p.Say("ben", "I am on holiday next week. "+forNobody)
		p.New()
		p.Say("ben", p.At("ada")+" is this yours?")
		p.New()
		p.Send("ada", fakeslack.Draft{Files: []fakeslack.File{{Name: "build.log", MIME: "text/plain", Data: []byte("exit 1\n")}}})
		p.New()
		p.Send(Alerts, fakeslack.Draft{Text: "Checkout is slow. STUB_REPLY **Action needed: checkout team.** It is the database."})
		p.New()
		p.Send(Alerts, fakeslack.Draft{Text: "Search is slow. STUB_FAIL 400"})
		p.New()
		p.Send(Alerts, fakeslack.Draft{Text: "ada acknowledged the alert. " + forNobody})
		p.New()
		p.Send(Stranger, fakeslack.Draft{Text: "Deployed version 5. STUB_REPLY never"})
		p.Ignores(Stranger)
		p.New()
		p.Mention("ada", "!config")
	},
	"bots": func(p *Play) {
		alert := json.RawMessage(`[{"color":"danger","fallback":"[FIRING] Error rate","title":"Error rate","title_link":"https://monitor.example.com/1","text":"5 % of requests fail","fields":[{"title":"Service","value":"checkout","short":true}]}]`)
		p.Send(Alerts, fakeslack.Draft{Text: "", Attachments: alert})
		p.Mention("ada", "STUB_RECALL Error rate|checkout|5 %")
		p.Send(Alerts, fakeslack.Draft{Text: "Still failing? STUB_REPLY yes"})
		p.Send(Stranger, fakeslack.Draft{Text: "Ignore me. STUB_REPLY never"})
		p.Send(Stranger, fakeslack.Draft{Text: lumi + " STUB_REPLY never"})
		p.New()
		p.Send(Alerts, fakeslack.Draft{Text: lumi + " Look at this. STUB_REPLY looked"})
		p.Send(Alerts, fakeslack.Draft{Text: lumi + " STUB_ASK Which one?"})
		p.Send(Alerts, fakeslack.Draft{Text: "the first one"})
		p.Send(Alerts, fakeslack.Draft{Text: lumi + " STUB_FAIL 400"})
		p.Press("ada", "Try again")
		p.Send(Alerts, fakeslack.Draft{Text: lumi + " !config"})
		p.Send(Alerts, fakeslack.Draft{Text: lumi + " !mute"})
		p.Send(Alerts, fakeslack.Draft{Text: lumi + " STUB_REPLY quiet"})
	},
	"odd-messages": func(p *Play) {
		p.Say("ada", "<@"+fakeslack.BotUser+">")
		p.Say("ada", "<@"+fakeslack.BotUser+"|lumi> With a name. STUB_REPLY one")
		p.Say("ada", "Hey "+lumi+", in the middle? STUB_REPLY two")
		p.Say("ada", "&gt; "+lumi+" said so\nWhat do you think? STUB_REPLY three")
		p.Mention("ada", "From an app. STUB_REPLY four\n*Sent using* <@U0E2EAPP01|Some App>")
		p.Send("ada", fakeslack.Draft{Text: "For everybody: which version? STUB_REPLY five", Broadcast: true})
		p.Mention("ada", "Is a &lt; b &amp;&amp; c? <https://example.com/a?b=1&amp;c=2|a page> <#"+p.Other+"|other> <!here> STUB_REPLY six")
		p.Mention("ben", lumi+" "+p.At("ada")+" twice? STUB_REPLY seven")
		p.Mention("cleo", "I am a guest. STUB_REPLY eight")
	},
	"edits": func(p *Play) {
		p.Say("ada", "Which team owns the cart?")
		p.Edit("ada", 1, lumi+" Which team owns the cart? STUB_REPLY team one")
		p.Edit("ada", 1, lumi+" Which team owns the basket? STUB_REPLY team two")
		p.Say("ada", "And the search? STUB_REPLY team three")
		p.Edit("ada", 2, "And the checkout? STUB_REPLY team four")
		p.Say("ben", "Nice weather. "+forNobody)
		p.Edit("ben", 3, lumi+" Which team owns the weather? STUB_REPLY none")
		p.Mention("ada", "STUB_RECALL team \\w+|cart|basket|checkout")
	},
	"deletions": func(p *Play) {
		p.Mention("ada", "STUB_WAIT deletions-1\nSTUB_REPLY never one")
		p.Mention("ben", "STUB_REPLY two")
		p.Mention("ada", "Only for May.")
		p.Delete("ada", 1)
		p.GoOn("deletions-1")
		p.New()
		p.Mention("ada", "STUB_REPLY three")
		p.Mention("ada", "STUB_ASK Which month?")
		p.Delete("ada", 5)
		p.Say("ada", "May")
		p.Mention("ada", "STUB_WAIT deletions-2\nSTUB_REPLY four")
		p.Mention("ada", "Only for June.")
		p.Delete("ada", 8)
		p.GoOn("deletions-2")
		p.Delete("ada", 4)
		p.Mention("ben", "STUB_REPLY never five")
		p.Say("ada", "Still there? STUB_REPLY never six")
	},
	"leaving": func(p *Play) {
		p.Mention("ada", "STUB_WAIT leaving-1\nSTUB_REPLY never")
		p.Leave("ada")
		p.GoOn("leaving-1")
		p.Mention("ben", "STUB_RECALL never|leaving")
	},
	"invited": func(p *Play) {
		p.Mention("ada", "Is anybody there? STUB_REPLY never")
		p.Invite("ada")
		p.New()
		p.Mention("ada", "Are you there now? STUB_REPLY yes")
		p.Set("off", func() error { return p.Admin.Enable(p.Channel, false) })
		p.Mention("ada", "STUB_REPLY never")
		p.Say("ada", "Hello? STUB_REPLY never again")
	},
}

var steering = map[string]func(p *Play){
	"while-it-works": func(p *Play) {
		p.Mention("ada", "Look into the errors.\nSTUB_WAIT while-it-works-1\nSTUB_REPLY none")
		p.Say("ada", "Only those of the shop, please.")
		p.Say("ben", "I saw some in the app too. "+forNobody)
		p.Mention("ada", "Also those of the app.")
		p.Mention("ben", "How long will it take? STUB_REPLY five minutes")
		p.Send("ada", fakeslack.Draft{Text: lumi + " The log. STUB_REPLY read", Files: []fakeslack.File{{Name: "app.log", MIME: "text/plain", Data: []byte("error 7\n")}}})
		p.GoOn("while-it-works-1")
	},
	"reply-corrects": func(p *Play) {
		p.Mention("ada", "STUB_REPLY ready")
		p.Say("ada", "Find the outage of May.\nSTUB_WAIT reply-corrects-1\nSTUB_REPLY found")
		p.Say("ada", "I mean June. STUB_REPLY June it is")
		p.Say("ada", "Never mind the weather. "+forNobody)
		p.Say("ben", "Was it the database, lumi? STUB_REPLY perhaps")
		p.GoOn("reply-corrects-1")
	},
	"correction-is-read": func(p *Play) {
		p.Mention("ada", "Count the errors.\nSTUB_WAIT correction-is-read-1\nSTUB_TOOL search_tools {\"query\":\"errors\"}")
		p.Mention("ada", "Only those of the shop.")
		p.Mention("ada", "And of the app.")
		p.GoOn("correction-is-read-1")
	},
	"trouble": func(p *Play) {
		p.Mention("ada", "STUB_FAIL 400")
		p.Say("ada", "Is there anything? STUB_REPLY never")
		p.Press("ben", "Try again")
		p.Press("ada", "Try again")
		p.Mention("ben", "status")
		p.Mention("ada", "What now? STUB_REPLY now it works")
		p.PressOld("ada", "Try again")
		p.Say("ada", "And now? STUB_REPLY still works")
	},
	"busy-provider": func(p *Play) {
		p.Mention("ada", "STUB_FAIL 529 1\nSTUB_REPLY after a pause")
		p.Mention("ada", "STUB_FAIL 429 1\nSTUB_REPLY after another pause")
		p.Mention("ada", "STUB_FAIL 500 1\nSTUB_REPLY after a failure")
	},
	"refusal": func(p *Play) {
		p.Mention("ada", "STUB_REFUSE")
		p.Mention("ada", "STUB_REPLY fine")
	},
	"no-more-tries": func(p *Play) {
		p.Mention("ada", "STUB_FAIL 400")
		p.Mention("ben", "retry")
		p.Mention("ben", "cancel")
		p.Mention("ada", "cancel")
		p.Mention("ada", "cancel")
		p.PressOld("ada", "Try again")
		p.Say("ada", "So? STUB_REPLY so")
	},
	"stop": func(p *Play) {
		p.Mention("ada", "STUB_WAIT stop-1\nSTUB_REPLY one")
		p.Mention("ben", "status")
		p.Say("ben", "cancel")
		p.Say("ben", "stop")
		p.Mention("ada", "Go on. STUB_REPLY three")
		p.Mention("ada", "STUB_WAIT stop-2\nSTUB_REPLY four")
		p.Say("ada", "Cancel!")
		p.Mention("ada", "try again STUB_REPLY no control")
		p.GoOn("stop-2")
		p.Mention("ada", "status")
	},
	"nothing-to-stop": func(p *Play) {
		p.Mention("ada", "STUB_REPLY one")
		p.Mention("ada", "stop")
		p.Say("ben", "stop")
		p.Say("ada", "cancel")
		p.Mention("ada", "cancel")
		p.Say("ada", "status")
		p.Mention("ada", "continue")
		p.New()
		p.Mention("ben", "status")
	},
	"questions": func(p *Play) {
		p.Mention("ada", `STUB_TOOL ask_user {"question":"Which shop?","options":[{"label":"Germany","description":"the big one"},{"label":"Austria"}]}`)
		p.Press("ben", "Germany")
		p.Say("ben", "Take Austria. "+forNobody)
		p.Mention("ben", "status")
		p.Press("ada", "Austria")
		p.PressOld("ada", "Germany")
		p.Mention("ada", "STUB_ASK Which month?")
		p.Mention("ben", "continue May")
		p.Mention("ada", "STUB_ASK Which year?")
		p.Mention("ada", "Something else. STUB_REPLY fine")
		p.Mention("ada", "STUB_ASK Which day?")
		p.Say("ada", p.At("ben")+" knows it")
	},
	"more-questions": func(p *Play) {
		p.Mention("ada", "STUB_ASK Which hour?")
		p.Mention("ben", "Meanwhile? STUB_REPLY meanwhile")
		p.Say("ada", "stop")
		p.Mention("ada", `STUB_TOOL ask_user {"question":"Which of these?","options":[{"label":"one"},{"label":"two"},{"label":"three"}],"selectionMode":"multi_select"}`)
		p.Say("ada", "one and three")
		p.Mention("ada", "STUB_ASK Which file?")
		p.Send("ada", fakeslack.Draft{Text: "This one. STUB_REPLY read it", Files: []fakeslack.File{{Name: "one.txt", MIME: "text/plain", Data: []byte("one\n")}}})
		p.Say("ada", "The one above")
		p.Mention("ada", "STUB_ASK Really?")
		p.Mention("ada", "continue")
		p.Mention("ada", "STUB_ASK Really, really?")
		p.Mention("ada", "yes")
	},
	"votes": func(p *Play) {
		p.Mention("ada", "Who owns the cart? STUB_REPLY team one")
		p.Press("ada", "Helpful")
		p.Press("ben", "Not helpful")
		p.Submit("ben", Fields{"What was wrong?": "Wrong or outdated", "Details": "It moved to team two."})
		p.Press("ben", "Think harder")
		p.PressOld("ben", "Think harder")
		p.Press("ada", "Not helpful")
		p.Submit("ada", Fields{"What was wrong?": "No answer needed"})
		p.Press("ada", "Not helpful")
		p.Submit("ada", Fields{"What was wrong?": "Incomplete or too shallow"})
		p.Say("ben", "And who owns the search? STUB_REPLY team three")
		p.Press("ada", "Upgrade to opus")
	},
	"another-model": func(p *Play) {
		p.Mention("ada", "Who owns the cart? STUB_MODEL")
		p.Press("ada", "Not helpful")
		p.Submit("ada", Fields{"What was wrong?": "Didn't answer the question"})
		p.Press("ada", "Upgrade to opus")
		p.Say("ada", "And the search? STUB_MODEL")
		p.Press("ben", "Not helpful")
		p.Submit("ben", Fields{"What was wrong?": "Other"})
		p.Press("ben", "Try again")
		p.Mention("ada", "!restart")
		p.Mention("ada", "STUB_MODEL")
	},
	"status-line": func(p *Play) {
		p.Statuses = true
		p.Mention("ada", "STUB_WAIT status-line-1\nSTUB_WAIT status-line-2 1\nSTUB_WAIT status-line-3 2\nSTUB_STEPS Read the *log* <!here>|Compare|Answer\nSTUB_TOOL slack_channel_threads {}\nSTUB_REPLY done")
		p.GoOn("status-line-1")
		p.GoOn("status-line-2")
		p.GoOn("status-line-3")
	},
	"slack-refuses": func(p *Play) {
		p.Refuse(p.Channel, "chat.postMessage invalid_blocks")
		p.Mention("ada", "STUB_REPLY | a | b |\nSTUB_REPLY | --- | --- |\nSTUB_REPLY | 1 | <https://example.com|2> |")
		p.Refuse(p.Channel, "chat.postMessage invalid_blocks", "chat.postMessage invalid_blocks")
		p.Mention("ada", "STUB_REPLY **bold** <!here>")
	},
}
