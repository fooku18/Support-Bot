package sandbox

import (
	"errors"
	"time"
)

const (
	Protocol    = 1
	Port        = 17080
	Root        = "/workspace"
	Cache       = "/cache"
	KeyHash     = "SANDBOX_KEY_SHA256"
	MostRead    = 2 << 20
	MostOutput  = 256 << 10
	MostMatches = 1000
	LongestPoll = 20 * time.Second
	MediaPath   = "/v1/media/"
	MostMedia   = 20 << 20
)

const (
	NotFound  = "not_found"
	Refused   = "refused"
	Exists    = "exists"
	Stale     = "stale"
	TooLarge  = "too_large"
	NoSpace   = "no_space"
	Invalid   = "invalid"
	Broken    = "broken"
	NoCommand = "no_command"
)

type Failure struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

func (f *Failure) Error() string { return f.Message }

func Is(err error, code string) bool {
	f, ok := errors.AsType[*Failure](err)
	return ok && f.Code == code
}

type Health struct {
	Protocol  int      `json:"protocol"`
	Checkouts []string `json:"checkouts"`
}

type Past struct {
	Call string `json:"call"`
}

type Start struct {
	ID         string `json:"id"`
	Text       string `json:"text"`
	Dir        string `json:"dir"`
	Seconds    int    `json:"seconds"`
	Background bool   `json:"background"`
}

type Follow struct {
	ID     string `json:"id"`
	Last   int    `json:"last"`
	Wait   int    `json:"wait"`
	Unread string `json:"unread"`
}

type Stop struct {
	ID string `json:"id"`
}

type StopRun struct {
	Run string `json:"run"`
}

type Command struct {
	Name     string        `json:"name"`
	Running  bool          `json:"running"`
	Exit     int           `json:"exit"`
	Signal   string        `json:"signal,omitempty"`
	TimedOut bool          `json:"timed_out,omitempty"`
	Stopped  bool          `json:"stopped,omitempty"`
	Output   []byte        `json:"output"`
	Before   int64         `json:"before"`
	Dropped  bool          `json:"dropped,omitempty"`
	Took     time.Duration `json:"took"`
}

type Listening struct {
	Port int `json:"port"`
	Wait int `json:"wait"`
}

type Path struct {
	Path string `json:"path"`
}

type File struct {
	Content  []byte    `json:"content,omitempty"`
	Sum      string    `json:"sum,omitempty"`
	Size     int64     `json:"size"`
	Dir      bool      `json:"dir,omitempty"`
	Modified time.Time `json:"modified"`
}

type Write struct {
	Call    string `json:"call"`
	Path    string `json:"path"`
	Content []byte `json:"content"`
	New     bool   `json:"new"`
	Sum     string `json:"sum,omitempty"`
	Answer  string `json:"answer"`
}

type MakeDir struct {
	Call    string `json:"call"`
	Path    string `json:"path"`
	Parents bool   `json:"parents"`
}

type Delete struct {
	Call      string `json:"call"`
	Path      string `json:"path"`
	Recursive bool   `json:"recursive"`
}

type Answer struct {
	Answer string `json:"answer"`
}

type List struct {
	Path      string   `json:"path"`
	Depth     int      `json:"depth"`
	Hidden    bool     `json:"hidden"`
	Dirs      bool     `json:"dirs"`
	Ignored   bool     `json:"ignored"`
	Exclude   string   `json:"exclude"`
	Extension string   `json:"extension"`
	Patterns  []string `json:"patterns"`
}

type Entry struct {
	Path string `json:"path"`
	Dir  bool   `json:"dir,omitempty"`
}

type Listed struct {
	Entries []Entry `json:"entries"`
	Cut     bool    `json:"cut,omitempty"`
}

type Search struct {
	Pattern    string `json:"pattern"`
	Path       string `json:"path"`
	IgnoreCase bool   `json:"ignore_case"`
	Hidden     bool   `json:"hidden"`
	PerFile    int    `json:"per_file"`
	Context    int    `json:"context"`
}

type Line struct {
	Number int    `json:"n"`
	Column int    `json:"c,omitempty"`
	Text   string `json:"t"`
}

type Found struct {
	Path  string `json:"path"`
	Lines []Line `json:"lines"`
}

type Matches struct {
	Files  []Found  `json:"files"`
	Count  int      `json:"count"`
	Partly string   `json:"partly,omitempty"`
	Large  []string `json:"large,omitempty"`
}

type RulesFor struct {
	Call   string   `json:"call"`
	Path   string   `json:"path"`
	Reader string   `json:"reader"`
	Files  []string `json:"files,omitempty"`
}

type Rule struct {
	Path string `json:"path"`
	Text string `json:"text"`
}

type Rules struct {
	Rules []Rule `json:"rules"`
}

type Import struct {
	Name    string   `json:"name"`
	URL     string   `json:"url"`
	Branch  string   `json:"branch"`
	Base    string   `json:"base"`
	Shallow []string `json:"shallow"`
}

type Restore struct {
	Name   string `json:"name"`
	Commit string `json:"commit"`
}

type Name struct {
	Name string `json:"name"`
}

type Tree struct {
	Tree    string `json:"tree"`
	Changed bool   `json:"changed"`
}

type Pack struct {
	Name string `json:"name"`
	Have string `json:"have"`
}

type Packed struct {
	Commit  string   `json:"commit"`
	Tree    string   `json:"tree"`
	Changed bool     `json:"changed"`
	Same    bool     `json:"same,omitempty"`
	LeftOut []string `json:"left_out,omitempty"`
}

type References struct {
	Text string `json:"text"`
}

type Referring struct {
	Files []string `json:"files"`
	Count int      `json:"count"`
}

type Dependency struct {
	Host    string `json:"host"`
	Project string `json:"project"`
}

type Provided struct {
	URLs []string `json:"urls"`
}

type Page struct {
	Call    string `json:"call"`
	URL     string `json:"url"`
	Width   int    `json:"width"`
	Height  int    `json:"height"`
	Seconds int    `json:"seconds"`
}

type Media struct {
	Name   string        `json:"name"`
	Size   int           `json:"size"`
	Length time.Duration `json:"length,omitempty"`
	Errors []string      `json:"errors,omitempty"`
}
