package llm

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"time"
)

type Kind string

const (
	Text      Kind = "text"
	Call      Kind = "call"
	Result    Kind = "result"
	Image     Kind = "image"
	Document  Kind = "document"
	Reasoning Kind = "reasoning"
	Search    Kind = "search"
	Native    Kind = "native"
)

type Block struct {
	Kind    Kind            `json:"kind"`
	Text    string          `json:"text,omitempty"`
	ID      string          `json:"id,omitempty"`
	Name    string          `json:"name,omitempty"`
	Input   json.RawMessage `json:"input,omitempty"`
	Error   bool            `json:"error,omitempty"`
	MIME    string          `json:"mime,omitempty"`
	Data    []byte          `json:"data,omitempty"`
	Tokens  int             `json:"tokens,omitempty"`
	Sources []Source        `json:"sources,omitempty"`
	Native  json.RawMessage `json:"native,omitempty"`
	Route   string          `json:"route,omitempty"`
	Seal    string          `json:"seal,omitempty"`
}

type Source struct {
	URL   string `json:"url"`
	Title string `json:"title,omitempty"`
	Age   string `json:"page_age,omitempty"`
}

type Role string

const (
	User      Role = "user"
	Assistant Role = "assistant"
)

type Message struct {
	Role   Role
	Blocks []Block
	Run    string
}

type ToolDef struct {
	Name        string
	Description string
	Input       any
}

type Caller struct {
	Purpose, Run, Team, Channel, Thread, User string
}

type Request struct {
	System   []string
	Messages []Message
	Tools    []ToolDef
	NoTools  bool
	Searches int
	Effort   string
	Schema   any
	For      Caller
}

type Stop string

const (
	StopEnd    Stop = "end"
	StopCalls  Stop = "calls"
	StopLength Stop = "length"
	StopPause  Stop = "pause"
	StopRefuse Stop = "refuse"
)

type Usage struct {
	Input      int `json:"input"`
	Output     int `json:"output"`
	CacheRead  int `json:"cache_read"`
	CacheWrite int `json:"cache_write"`
	Searches   int `json:"searches"`
}

type Prefix struct {
	Tools        string
	System       string
	ToolChoice   string
	MessagesHash string
	Messages     []string
}

func (p *Prefix) Extends(prev *Prefix) bool {
	if p == nil || prev == nil {
		return false
	}
	return p.Tools == prev.Tools &&
		p.System == prev.System &&
		p.ToolChoice == prev.ToolChoice &&
		len(p.Messages) >= len(prev.Messages) &&
		slices.Equal(p.Messages[:len(prev.Messages)], prev.Messages)
}

type Reply struct {
	Blocks []Block
	Stop   Stop
	Usage  Usage
	Prefix *Prefix
}

func (r Reply) Text() string { return JoinText(r.Blocks) }

func JoinText(blocks []Block) string {
	var out string
	for _, b := range blocks {
		switch b.Kind {
		case Text:
			out += b.Text
		case Search:
			out = ""
		}
	}
	return out
}

type Provider interface {
	Send(ctx context.Context, m Model, r Request) (Reply, error)
}

type Failure struct {
	Status     int
	Reason     string
	Retry      bool
	RetryAfter time.Duration
}

func (f *Failure) Error() string {
	if f.Status > 0 {
		return fmt.Sprintf("the model answered HTTP %d: %s", f.Status, f.Reason)
	}
	return "the model did not answer: " + f.Reason
}
