package conversations

import (
	"errors"
	"strings"

	"lumi/e2e/fakeslack"
)

const settingsButton = "Edit settings"

var commands = map[string]func(p *Play){
	"help": func(p *Play) {
		p.Mention("ada", "!help")
		p.Mention("ada", "help")
		p.Mention("ada", "!HELP me please")
		p.Mention("ada", "!nonsense")
		p.Mention("ada", "!")
		p.Mention("ada", "!hlep")
		p.Say("ada", "!help")
		p.Say("ada", "!config")
		p.Mention("cleo", "!help")
		p.Set("servers that the channel does not have", func() error {
			return errors.Join(p.Admin.Server("Release notes", true), p.Admin.Server("Inventory <data>", true), p.Admin.Server("Audit archive", false))
		})
		p.Mention("ada", "!help")
	},
	"memory": func(p *Play) {
		p.Mention("ada", "!memory")
		p.Mention("ada", "!memory remember The deploy day is *Tuesday*.")
		p.Mention("ada", "What day? STUB_SYSTEM deploy day[^\n]*")
		p.Mention("ben", "!memory remember Ask "+p.At("ada")+" about the shop.\nSecond line.")
		p.Mention("ben", "!memory list")
		p.Mention("ben", "!memory list 2")
		id := p.Found(`#(\d+)[^#]*deploy day`)
		p.Mention("ada", "!memory replace #"+id+" The deploy day is Thursday.")
		p.Mention("ada", "!memory delete #"+id)
		p.Mention("ada", "!memory delete #"+id)
		p.Mention("ada", "!memory delete the first")
		p.Mention("ada", "!memory remember")
		p.Mention("ada", "!memory remember "+strings.Repeat("too long ", 80))
		p.Mention("ada", "!memory forget #1")
		p.Mention("cleo", "!memory remember A guest was here.")
		p.Mention("cleo", "!memory")
		p.Mention("ada", "!memory")
	},
	"mute": func(p *Play) {
		p.Mention("ada", "!mute")
		p.New()
		p.Mention("ada", "STUB_REPLY one")
		p.Mention("ben", "!mute")
		p.Mention("ben", "!mute")
		p.Say("ada", "Anybody? STUB_REPLY never")
		p.Mention("ada", "STUB_REPLY two")
		p.Say("ada", "Still quiet? STUB_REPLY never")
		p.Mention("ada", "!unmute")
		p.Mention("ada", "!unmute")
		p.Say("ada", "And now? STUB_REPLY three")
		p.Mention("ada", "!mute please")
	},
	"restart": func(p *Play) {
		p.Mention("ada", "The word is apple. STUB_REPLY noted")
		p.Mention("ada", "!restart")
		p.Mention("ada", "Which word? STUB_RECALL apple|noted")
		p.Mention("ada", "STUB_ASK Really?")
		p.Mention("ada", "!restart")
		p.Say("ada", "Yes")
		p.New()
		p.Mention("ada", "!restart")
	},
	"fork": func(p *Play) {
		p.Mention("ada", "The word is apple. STUB_REPLY noted")
		p.Mention("ben", "!fork")
		p.Mention("ben", "!fork Go on with it. STUB_REPLY forked")
		p.Mention("ada", "!fork <#"+p.Other+"> Go on there.")
		p.Mention("ada", "!fork <#"+p.Other+">")
		p.Send("ada", fakeslack.Draft{Text: lumi + " !fork With a file.", Files: []fakeslack.File{{Name: "a.txt", MIME: "text/plain", Data: []byte("a")}}})
		p.Mention("cleo", "!fork As a guest. STUB_REPLY forked")
		p.New()
		p.Mention("ada", "!fork Nothing to fork.")
	},
	"feedback": func(p *Play) {
		p.Mention("ada", "!feedback It is slow.\nVery slow.")
		p.Press("ada", "Send feedback")
		p.Submit("ada", Fields{"Feedback": "It is slow, but good."})
		p.Mention("ben", "!feedback")
		p.Press("ben", "Send feedback")
		p.Submit("ben", Fields{"Feedback": "  "})
		p.Submit("ben", Fields{"Feedback": "Nothing more."})
	},
	"config": func(p *Play) {
		p.Mention("ada", "!config")
		p.Press("ada", settingsButton)
		p.Submit("ada", Fields{"Instructions": "[config] Answer in short words.", "Effort": "low", "When I answer": "New top-level messages in the channel"})
		p.Mention("ada", "Which words? STUB_REPLY short ones")
		p.Mention("ben", "!config")
		p.Press("ben", settingsButton)
		p.Submit("ben", Fields{})
		p.Submit("ben", Fields{"Instructions": "", "When I answer": ""})
		p.SubmitAgo("ada", Fields{"Instructions": "[config] An old form."}, 1)
		p.Mention("ada", "!config")
		p.Press("ada", settingsButton)
		p.Submit("ada", Fields{"Instructions": strings.Repeat("x", 3000), "Instructions, continued": strings.Repeat("y", 1200)})
		p.Mention("ada", "!config please")
		p.Mention("cleo", "!config")
	},
	"config-in-the-channel": func(p *Play) {
		p.Say("ada", "Good morning. "+forNobody)
		p.New()
		p.Mention("ada", "!config")
		p.Press("ada", settingsButton)
		p.Set("a new prompt", func() error { return p.Admin.Prompt(p.Channel, "[config-in-the-channel] From the settings.") })
		p.Submit("ada", Fields{"Instructions": "[config-in-the-channel] From the form."})
		p.Mention("ada", "Which one? STUB_SYSTEM From the \\w+")
	},
	"new-settings": func(p *Play) {
		p.Mention("ada", "The word is apple. STUB_MODEL")
		p.Set("instructions", func() error { return p.Admin.Prompt(p.Channel, "[new-settings] Say please.") })
		p.Mention("ada", "Which word? STUB_RECALL apple")
		p.Set("another model", func() error { return p.Admin.Model(p.Channel, "opus") })
		p.Mention("ada", "Which word now? STUB_RECALL apple")
		p.Set("a budget", func() error { return p.Admin.Budget(p.Channel, "0") })
		p.Mention("ada", "What does it cost? STUB_REPLY never")
		p.Say("ben", "Is it empty? STUB_REPLY never")
	},
}
