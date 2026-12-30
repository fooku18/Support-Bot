package run_test

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/access"
	"lumi/internal/llm"
	"lumi/internal/run"
	"lumi/internal/schema"
	"lumi/internal/settings"
	"lumi/internal/spec"
	"lumi/internal/tool"
)

type reader struct {
	name, about string
	read        func(ctx context.Context, c settings.Connection) (tool.Result, error)
}

func kindOf(name string, readers ...reader) tool.Integration {
	return tool.Integration{
		Kind: settings.Kind{Name: name, Title: strings.ToUpper(name[:1]) + name[1:]},
		Tools: func(_ context.Context, c settings.Connection, _ settings.Credential) ([]tool.Tool, error) {
			var out []tool.Tool
			for _, r := range readers {
				out = append(out, tool.New(tool.Spec{Name: r.name, Description: r.about, Input: schema.Object()}, func(ctx context.Context, _ tool.Request, _ struct{}) (tool.Result, error) {
					if r.read == nil {
						return tool.Result{Text: r.name + " read " + c.Label}, nil
					}
					return r.read(ctx, c)
				}))
			}
			return out, nil
		},
	}
}

func (b *bench) use(kinds ...tool.Integration) {
	b.box = &tool.Toolbox{Settings: b.Settings, Kinds: kinds, Log: b.Log, Own: b.tools}
}

func (b *bench) connect(kind tool.Integration, label string) settings.Connection {
	b.T.Helper()
	c, err := rig.Connect(context.Background(), b.Settings, kind.Kind, label, nil, nil)
	b.Must(err)
	return c
}

func (b *bench) assign(kind, id string) {
	b.T.Helper()
	_, err := b.Settings.Assign(context.Background(), rig.Actor, fakeslack.TeamID, rig.Channel, map[string]string{kind: id})
	b.Must(err)
}

func (b *bench) edit(c settings.Connection, kind settings.Kind, e settings.Edit) {
	b.T.Helper()
	_, err := b.Settings.SaveConnection(context.Background(), rig.Actor, fakeslack.TeamID, c.ID, kind, e)
	b.Must(err)
}

func (b *bench) follow(e *run.Engine, s access.Subject, text string) access.Subject {
	b.T.Helper()
	next := b.Ask(rig.Requester, s.Thread, text)
	e.Wake(b.accept(next, text))
	return next
}

func names(r llm.Request) []string {
	out := []string{}
	for _, t := range r.Tools {
		if t.Name != "ask_user" {
			out = append(out, t.Name)
		}
	}
	return out
}

func results(r llm.Request) []string {
	var out []string
	for _, b := range r.Messages[len(r.Messages)-1].Blocks {
		if b.Kind == llm.Result {
			out = append(out, b.Text)
		}
	}
	return out
}

func several(calls ...string) (llm.Reply, error) {
	reply := llm.Reply{Stop: llm.StopCalls}
	for i, name := range calls {
		reply.Blocks = append(reply.Blocks, llm.Block{Kind: llm.Call, ID: fmt.Sprintf("%s-%d", name, i), Name: name, Input: []byte("{}")})
	}
	return reply, nil
}

func same(t *testing.T, what string, got, want []string) {
	t.Helper()
	if !slices.Equal(got, want) {
		t.Fatalf("%s: got %q, want %q", what, got, want)
	}
}

func TestARunHasTheToolsOfItsChannel(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "TOL-1", "TOL-2", "TOL-4", "TOL-5", "TOL-8")
	forge, wiki, board := kindOf("forge", reader{name: "forge_read", about: "Read the forge."}), kindOf("wiki", reader{name: "wiki_read", about: "Read pages. " + strings.Repeat("Long. ", 40)}), kindOf("board", reader{name: "board_read"})
	var b *bench
	var second settings.Connection
	own := tool.New(tool.Spec{Name: "update_steps", Description: "Show the steps.", Input: schema.Object(), Always: true}, func(context.Context, tool.Request, struct{}) (tool.Result, error) { return tool.Result{}, nil })
	b = newBench(t, func(_ context.Context, n int, r llm.Request) (llm.Reply, error) {
		switch n {
		case 1:
			return call("c1", "search_tools", `{"query":"forge steps"}`)
		case 2:
			b.assign("wiki", second.ID)
			return several("forge_read", "board_read")
		case 3:
			return several("wiki_read")
		}
		return text("done")
	}, own)
	b.use(forge, wiki, board)
	first := b.connect(forge, "Main")
	second = b.connect(wiki, "Pages")
	b.connect(board, "Unassigned")
	note := "Ask before you read archives."
	b.edit(first, forge.Kind, settings.Edit{Note: &note})
	b.assign("forge", first.ID)
	e, _ := b.engine()
	b.answers(b.ask(e, "go"), 1)

	seen := b.model.seen()
	same(t, "tools at first", names(seen[0]), []string{"search_tools", "update_steps"})
	same(t, "tools after the search", names(seen[1]), []string{"search_tools", "update_steps", "forge_read"})
	if got := seen[1].Tools[len(seen[1].Tools)-1].Description; got != "Read the forge.\n\nWorkspace admin note: Ask before you read archives." {
		t.Errorf("description: %q", got)
	}
	system := strings.Join(seen[0].System, "\n\n")
	contains(t, system, "call search_tools with a keyword query", "Available tools:\n- `forge_read`: Read the forge. Workspace admin note: Ask before you read archives.")
	if strings.Contains(system, "wiki_read") || strings.Contains(system, "update_steps`") {
		t.Errorf("the list holds a tool that is not there or always there:\n%s", system)
	}
	found := results(seen[1])[0]
	contains(t, found, `Found and loaded 1 tool(s): forge_read. Call them now."`)
	contains(t, results(seen[2])[0], "forge_read read Main")
	contains(t, results(seen[2])[1], `There is no tool named "board_read"`)
	contains(t, strings.Join(seen[2].System, "\n\n"), "- `wiki_read`: "+("Read pages. " + strings.Repeat("Long. ", 40))[:147]+"...")
	contains(t, results(seen[3])[0], "wiki_read read Pages")
}

func TestAConnectionTakenAwayDuringARun(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "TOL-3")
	off, moved, renewed := false, map[string]any{"host": "new.example.com"}, settings.Credential{"token": "synthetic-renewed"}
	for name, take := range map[string]func(b *bench, kind settings.Kind, old, other settings.Connection){
		"turned off": func(b *bench, kind settings.Kind, old, _ settings.Connection) {
			b.edit(old, kind, settings.Edit{Enabled: &off})
		},
		"moved": func(b *bench, kind settings.Kind, old, _ settings.Connection) {
			b.edit(old, kind, settings.Edit{Settings: moved})
		},
		"renewed": func(b *bench, kind settings.Kind, old, _ settings.Connection) {
			b.edit(old, kind, settings.Edit{Credential: renewed})
		},
		"unassigned": func(b *bench, _ settings.Kind, _, _ settings.Connection) { b.assign("forge", "") },
		"replaced":   func(b *bench, _ settings.Kind, _, other settings.Connection) { b.assign("forge", other.ID) },
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			var b *bench
			var forge tool.Integration
			var old, other settings.Connection
			forge = kindOf("forge", reader{name: "forge_read", read: func(_ context.Context, c settings.Connection) (tool.Result, error) {
				if c.ID == old.ID {
					take(b, forge.Kind, old, other)
				}
				return tool.Result{Text: "read " + c.Label}, nil
			}})
			forge.Fields = []settings.Field{{Name: "host", Label: "Host", Optional: true}, {Name: "token", Label: "Token", Secret: true, Optional: true}}
			b = newBench(t, func(_ context.Context, n int, r llm.Request) (llm.Reply, error) {
				if n == 1 {
					return several("forge_read", "forge_read")
				}
				if n == 3 {
					return several("forge_read")
				}
				return text(strings.Join(results(r), " | "))
			})
			b.use(forge)
			old, other = b.connect(forge, "Old"), b.connect(forge, "Other")
			b.assign("forge", old.ID)
			e, _ := b.engine()
			s := b.ask(e, "go")
			gone := `There is no tool named "forge_read" here now.`
			second, tools, later := gone, []string{}, gone
			switch name {
			case "renewed":
				second, tools, later = "read Old", []string{"search_tools", "forge_read"}, "read Old"
			case "moved":
				later = "read Old"
			case "replaced":
				later = "read Other"
			}
			contains(t, b.answers(s, 1)[0], "read Old | "+second)
			same(t, "tools after the change", names(b.model.seen()[1]), tools)
			b.follow(e, s, "again")
			contains(t, b.answers(s, 2)[1], later)
		})
	}
}

func TestAPictureOfAToolReachesTheModel(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-12")
	look := func(id string) llm.Block {
		return llm.Block{Kind: llm.Call, ID: id, Name: "lookup", Input: []byte("{}")}
	}
	b := newBench(t, func(_ context.Context, n int, _ llm.Request) (llm.Reply, error) {
		if n == 1 {
			return llm.Reply{Blocks: []llm.Block{look("a"), look("b")}, Stop: llm.StopCalls}, nil
		}
		return text("seen")
	}, lookup(func(context.Context) (tool.Result, error) {
		return tool.Result{Text: "a page", Images: []llm.Block{{Kind: llm.Image, Name: "page.png", MIME: "image/png", Data: []byte("png")}}}, nil
	}))
	e, stop := b.engine()
	defer stop()
	b.answers(b.ask(e, "show the page"), 1)
	last := b.model.seen()[1].Messages
	var kinds []string
	for _, block := range last[len(last)-1].Blocks {
		kinds = append(kinds, string(block.Kind)+" "+block.Name)
	}
	if got := strings.Join(kinds, ", "); got != "result lookup, result lookup, image page.png, image page.png" {
		t.Errorf("the model gets %s", got)
	}
}

func TestFoundToolsStayLoaded(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "TOL-7")
	forge := kindOf("forge", reader{name: "forge_read", about: "Read projects."}, reader{name: "forge_list", about: "List pipelines."}, reader{name: "forge_other", about: "Something else."})
	b := newBench(t, func(_ context.Context, n int, r llm.Request) (llm.Reply, error) {
		switch n {
		case 1:
			return call("c1", "search_tools", `{"query":"projects"}`)
		case 2:
			return several("forge_list")
		}
		return text("done")
	})
	b.use(forge)
	b.assign("forge", b.connect(forge, "Main").ID)
	e, stop := b.engine()
	s := b.ask(e, "go")
	b.answers(s, 1)
	stop()
	e, _ = b.engine()
	b.follow(e, s, "again")
	b.answers(s, 2)
	seen := b.model.seen()
	same(t, "tools of the next request after a restart", names(seen[3]), []string{"search_tools", "forge_read", "forge_list"})
	b.answers(b.ask(e, "in another thread"), 1)
	seen = b.model.seen()
	same(t, "tools of another conversation", names(seen[4]), []string{"search_tools"})
}

func TestAToolCalledWithoutASearchRunsAndStays(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "TOL-7", "TOL-1")
	forge, wiki := kindOf("forge", reader{name: "forge_read", about: "Read projects."}), kindOf("wiki", reader{name: "wiki_read"})
	b := newBench(t, func(_ context.Context, n int, _ llm.Request) (llm.Reply, error) {
		if n == 1 {
			return several("forge_read", "wiki_read")
		}
		return text("done")
	})
	b.use(forge, wiki)
	b.assign("forge", b.connect(forge, "Main").ID)
	b.connect(wiki, "Of another channel")
	e, _ := b.engine()
	b.answers(b.ask(e, "go"), 1)
	seen := b.model.seen()
	if len(seen[0].Findable) != 1 || seen[0].Findable[0].Name != "forge_read" {
		t.Fatalf("the model can find %v", seen[0].Findable)
	}
	same(t, "tools at first", names(seen[0]), []string{"search_tools"})
	contains(t, results(seen[1])[0], "forge_read read Main")
	contains(t, results(seen[1])[1], `There is no tool named "wiki_read" here now.`)
	same(t, "tools after the call", names(seen[1]), []string{"search_tools", "forge_read"})
}

func TestCallsOfAStepRunInOrder(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "TOL-9")
	var log []string
	slow := func(name string, takes time.Duration) reader {
		return reader{name: name, read: func(context.Context, settings.Connection) (tool.Result, error) {
			log = append(log, name+" starts")
			time.Sleep(takes)
			log = append(log, name+" ends")
			return tool.Result{Text: name}, nil
		}}
	}
	forge := kindOf("forge", slow("first", 60*time.Millisecond), slow("second", 20*time.Millisecond), slow("third", 0))
	b := newBench(t, func(_ context.Context, n int, r llm.Request) (llm.Reply, error) {
		if n == 1 {
			return several("first", "second", "third")
		}
		return text(strings.Join(results(r), " "))
	})
	b.use(forge)
	b.assign("forge", b.connect(forge, "Main").ID)
	e, _ := b.engine()
	contains(t, b.answers(b.ask(e, "go"), 1)[0], "first second third")
	same(t, "order", log, []string{"first starts", "first ends", "second starts", "second ends", "third starts", "third ends"})
}

func TestEveryCallHasItsOwnResult(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "TOL-23")
	made := 0
	counting := func(s tool.Spec) tool.Tool {
		s.Input = schema.Object()
		return tool.New(s, func(context.Context, tool.Request, struct{}) (tool.Result, error) {
			made++
			return tool.Result{Text: fmt.Sprintf("%s %d", s.Name, made)}, nil
		})
	}
	var got []string
	b := newBench(t, func(_ context.Context, n int, r llm.Request) (llm.Reply, error) {
		if n > 1 {
			got = append(got, results(r)...)
		}
		if n > 4 {
			return text("done")
		}
		return call("call_0", []string{"look", "change"}[n%2], "{}")
	}, counting(tool.Spec{Name: "look"}), counting(tool.Spec{Name: "change", Writes: true}))
	e, _ := b.engine()
	b.answers(b.ask(e, "go"), 1)
	same(t, "results", got, []string{"change 1", "look 2", "change 3", "look 4"})
}

func TestTheModelReadsWhichToolsAreMissing(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "TOL-16")
	works, refused, damaged, incomplete, crashing := kindOf("works", reader{name: "works_read"}), kindOf("refused", reader{name: "refused_read"}), kindOf("damaged", reader{name: "damaged_read"}), kindOf("incomplete", reader{name: "incomplete_read"}), kindOf("crashing")
	secret := []settings.Field{{Name: "token", Label: "Token", Secret: true}}
	damaged.Fields = secret
	crashing.Tools = func(context.Context, settings.Connection, settings.Credential) ([]tool.Tool, error) {
		panic("no tools")
	}
	b := newBench(t, func(_ context.Context, n int, r llm.Request) (llm.Reply, error) {
		if n == 1 {
			return several("works_read")
		}
		return text(strings.Join(results(r), " "))
	})
	for _, kind := range []tool.Integration{works, refused, damaged, incomplete, crashing} {
		c, err := rig.Connect(t.Context(), b.Settings, kind.Kind, kind.Title, nil, map[bool]settings.Credential{true: {"token": "synthetic-token"}}[kind.Fields != nil])
		b.Must(err)
		b.assign(kind.Name, c.ID)
		if kind.Name == "refused" {
			b.Must(b.Settings.RecordCheck(t.Context(), c, "The token expired."))
		}
	}
	_, err := b.DB.Exec(t.Context(), "update connections set credential = 'damaged' where kind = 'damaged'")
	b.Must(err)
	incomplete.Fields = secret
	b.use(works, refused, damaged, incomplete, crashing)
	e, _ := b.engine()
	contains(t, b.answers(b.ask(e, "go"), 1)[0], "works_read read Works")
	contains(t, strings.Join(b.model.seen()[0].System, "\n\n"), "- `works_read`",
		"These assigned tools are unavailable in this run: Crashing, Damaged, Incomplete, Refused. If the request needs one of them, say that it is temporarily unavailable")
}

func TestARunSurvivesAFailingTool(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "TOL-15")
	fails := lookup(func(context.Context) (tool.Result, error) {
		return tool.Result{}, errors.New("the forge answered 502")
	})
	crashes := change(func(context.Context) (tool.Result, error) { panic("index out of range") })
	third := tool.New(tool.Spec{Name: "third", Input: schema.Object()}, func(context.Context, tool.Request, struct{}) (tool.Result, error) { panic("nil map") })
	b := newBench(t, func(_ context.Context, n int, r llm.Request) (llm.Reply, error) {
		if n == 1 {
			return several("lookup", "change", "third")
		}
		return text(strings.Join(results(r), " | "))
	}, fails, crashes, third)
	e, _ := b.engine()
	contains(t, b.answers(b.ask(e, "go"), 1)[0], "the forge answered 502 | It is unknown whether this took effect", "| the tool crashed")
}

func TestInstructionsReachTheModel(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SET-4")
	b := newBench(t, func(_ context.Context, n int, r llm.Request) (llm.Reply, error) { return text("done") })
	_, err := b.Settings.SaveDefaults(t.Context(), rig.Actor, fakeslack.TeamID, func(d *settings.Defaults) { d.Instructions = "Be brief." })
	b.Must(err)
	b.Must(rig.Choose(t.Context(), b.Settings, rig.Channel, func(c *settings.Choices) { c.Instructions = "Answer in verse." }))
	e, _ := b.engine()
	s := b.ask(e, "go")
	b.answers(s, 1)
	b.Must(rig.Choose(t.Context(), b.Settings, rig.Channel, func(c *settings.Choices) { c.Instructions = "Answer in prose." }))
	b.follow(e, s, "again")
	b.answers(s, 2)
	for i, own := range []string{"Answer in verse.", "Answer in prose."} {
		contains(t, strings.Join(b.model.seen()[i].System, "\n\n"), "<workspace_instructions>\nBe brief.\n</workspace_instructions>\n\n<channel_instructions>\n"+own+"\n</channel_instructions>")
	}
}
