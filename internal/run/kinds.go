package run

const (
	Mention = "mention"
	Reply   = "reply"
)

type Kind struct {
	Asked   bool
	Retry   bool
	Asks    bool
	Correct bool
	Changes bool
	Ends    bool
}

var kinds = map[string]Kind{
	Mention: {Asked: true, Retry: true, Asks: true, Correct: true, Changes: true, Ends: true},
	Reply:   {Retry: true, Asks: true, Correct: true},
}

func (r Run) kind() Kind { return kinds[r.Kind] }
