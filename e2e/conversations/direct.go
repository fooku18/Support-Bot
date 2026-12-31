package conversations

import "lumi/e2e/fakeslack"

var direct = map[string]func(p *Play){
	"direct": func(p *Play) {
		p.Directly("ada")
		p.Say("ada", "How many parcels are late? STUB_REPLY forty-two")
		p.Say("ada", "And in the north? STUB_REPLY forty-one")
		p.Mention("ada", "Both once more? STUB_RECALL forty-two|forty-one")
		p.Say("ada", "STUB_ASK Which shop?")
		p.Say("ada", "The one in Berlin")
		p.Say("ada", "!memory remember a secret")
		p.Say("ada", "!help")
		p.Say("ada", "!restart")
		p.Send("ada", fakeslack.Draft{Text: "What does it say? STUB_REPLY read it", Files: []fakeslack.File{{Name: "one.txt", MIME: "text/plain", Data: []byte("one\n")}}})
		p.New()
		p.Say("ada", "Another matter. STUB_REPLY fine")
		p.Press("ada", "Helpful")
		p.Say("ada", "STUB_FAIL 400")
		p.Press("ada", "Try again")
		p.Say("ada", "STUB_WAIT direct-1\nSTUB_REPLY never")
		p.Say("ada", "stop")
	},
	"direct-guest": func(p *Play) {
		p.Directly("cleo")
		p.Say("cleo", "Can I ask you something? STUB_REPLY never")
		p.Say("cleo", "!help")
	},
}
