package conversations

const (
	clones  = "\nSTUB_TOOL clone_repository {\"project\":\"group\\/app\"}\nSTUB_TOOL propose_plan "
	rounded = `"plan":{"goal":"Prices show cents.","sideEffects":"Old carts are rounded too.","acceptance":{"case":"The price reads 1.50","fixture":"price.txt","expected":"two decimals"},"changes":[{"file":"app\/price.txt","what":"The price has cents","symbols":[],"noSymbolsBecause":"it is a plain text file"}],"checks":[],"outOfScope":["the tax"],"assumptions":["half up"]}}`
	atOnce  = clones + "{" + rounded
	shown   = clones + `{"showFirst":true,` + rounded
)

var changes = map[string]func(p *Play){
	"changes": func(p *Play) {
		p.Set("work on code", func() error { return p.Code(p.Channel) })
		p.Mention("ada", "Show cents in group/app."+atOnce)
		p.New()
		p.Mention("ada", "Show cents."+atOnce)
		p.Press("ben", "Allow changes")
		p.Folds(1)
		p.New()
		p.Mention("ada", "Show cents."+atOnce)
		p.Press("ada", "Don’t")
		p.New()
		p.Mention("ada", "Show me a plan first: cents in group/app."+shown)
		p.Say("ada", "Does it round half up?")
		p.New()
		p.Mention("ada", "Show me a plan first: cents."+shown)
		p.Press("ada", "Build it")
		p.Folds(2)
	},
	"everybody-steers": func(p *Play) {
		p.Set("work on code", func() error { return p.Code(p.Channel) })
		p.Mention("ada", "Show cents in group/app."+atOnce+"\nSTUB_REPLY cents it is")
		p.Say("ben", "Let’s round down.\nSTUB_WAIT everybody-steers-1\nSTUB_TOOL search_tools {\"query\":\"prices\"}\nSTUB_REPLY rounded down")
		p.Say("ada", "Only for new carts.")
		p.Say("ben", "Lunch at one? "+forNobody)
		p.Say("ada", p.At("ben")+" is that what you meant?")
		p.GoOn("everybody-steers-1")
		p.Mention("ada", "And the tax?\nSTUB_ASK Which rate?")
		p.Say("ben", "the lower one")
		p.Folds(1)
		p.Say("ben", "stop")
		p.Say("ben", "Could you show the tax too? STUB_REPLY yes, mention me for that")
	},
}
