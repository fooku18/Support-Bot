package run

const (
	Mention = "mention"
	Reply   = "reply"
)

type Kind struct {
	Retry   bool
	Asks    bool
	Correct bool
	Changes bool
}

var kinds = map[string]Kind{
	Mention: {Retry: true, Asks: true, Correct: true, Changes: true},
	Reply:   {Retry: true, Asks: true, Correct: true},
}

func (r Run) kind() Kind { return kinds[r.Kind] }
