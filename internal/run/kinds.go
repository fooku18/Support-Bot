package run

const (
	Mention = "mention"
	Reply   = "reply"
	Change  = "change"
	Repair  = "repair"
)

type Kind struct {
	Asked   bool
	Retry   bool
	Asks    bool
	Correct bool
	Changes bool
	Ends    bool
	Narrow  bool
}

var kinds = map[string]Kind{
	Mention: {Asked: true, Retry: true, Asks: true, Correct: true, Changes: true, Ends: true},
	Reply:   {Retry: true, Asks: true, Correct: true},
	Change:  {Asked: true, Retry: true, Asks: true, Correct: true, Changes: true},
	Repair:  {Asks: true, Correct: true, Changes: true, Narrow: true},
}

func (r Run) kind() Kind { return kinds[r.Kind] }

func (r Run) Narrow() bool { return r.kind().Narrow }
