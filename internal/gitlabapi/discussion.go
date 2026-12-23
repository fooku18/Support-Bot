package gitlabapi

type Position struct {
	Type    string `json:"position_type"`
	Base    string `json:"base_sha"`
	Start   string `json:"start_sha"`
	Head    string `json:"head_sha"`
	OldPath string `json:"old_path"`
	NewPath string `json:"new_path"`
	OldLine int    `json:"old_line,omitempty"`
	NewLine int    `json:"new_line,omitempty"`
}

func (p *Position) Place() (path string, line int) {
	switch {
	case p == nil:
		return "", 0
	case p.NewLine > 0:
		return p.NewPath, p.NewLine
	case p.OldLine > 0:
		return p.OldPath, p.OldLine
	case p.NewPath != "":
		return p.NewPath, 0
	}
	return p.OldPath, 0
}

type Comment struct {
	Note
	Internal     bool      `json:"internal"`
	Confidential bool      `json:"confidential"`
	Resolvable   bool      `json:"resolvable"`
	Resolved     bool      `json:"resolved"`
	Position     *Position `json:"position"`
}

func (c Comment) By() Person {
	if c.Author == nil {
		return Person{}
	}
	return *c.Author
}

type Discussion struct {
	ID    string    `json:"id"`
	Notes []Comment `json:"notes"`
}

func (d Discussion) Resolved() bool {
	can := false
	for _, n := range d.Notes {
		if n.Resolvable && !n.Resolved {
			return false
		}
		can = can || n.Resolvable
	}
	return can
}

type Todo struct {
	ID        int64  `json:"id"`
	Action    string `json:"action_name"`
	URL       string `json:"target_url"`
	CreatedAt string `json:"created_at"`
	Project   *struct {
		ID int64 `json:"id"`
	} `json:"project"`
	Target *struct {
		IID int64 `json:"iid"`
	} `json:"target"`
}

func (a Account) Named() bool    { return a.ID > 0 }
func (d Discussion) Named() bool { return d.ID != "" }
func (t Todo) Named() bool       { return t.ID > 0 }
