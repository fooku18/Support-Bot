package codemode

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"maps"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"lumi/internal/schema"
	"lumi/internal/settings"
	"lumi/internal/tool"
)

const (
	purpose = "Execute a TypeScript program that orchestrates the available tools in a sandbox. Prefer this over calling tools one at a time when a task needs multiple tool calls, batching, aggregation, or arithmetic."
	rules   = "# Code Mode\n\nYou have access to the `execute_typescript` tool. Instead of calling tools one at a time,\nwrite a single TypeScript program that orchestrates them and returns one result.\n\nRules:\n" +
		"- Call the available tools via the `external_*` functions declared below. Each\n  returns a Promise — `await` it.\n" +
		"- Batch independent calls with `Promise.all`. Do arithmetic and data shaping in\n  JavaScript, not in your head.\n" +
		"- End the program by `return`-ing the final value (objects/arrays are fine).\n" +
		"- The only supported capabilities are the `external_*` functions and `inZone`. There is no\n  filesystem, network, process, timer or module access.\n" +
		"- Dates are in UTC. For the hour, day or weekday in a time zone call `inZone(date, 'Europe/Berlin')`\n  with a Date, an ISO string or milliseconds. It returns { year, month, day, hour, minute, second, weekday, iso },\n  such as { ..., month: 7, ..., weekday: 'Monday', iso: '2026-07-06T09:30:00+02:00' }.\n" +
		"- There is no `Intl`. `toLocaleString`, `toLocaleDateString`, `toLocaleTimeString` and `localeCompare` refuse\n  a locale and options.\n" +
		"- Use `console.log` for debugging; logs are captured and returned.\n\nAvailable functions:"
	shape = "Every external_* function resolves to { ok: true, data } with the parsed JSON response, or to { ok, output } with the text of a non-JSON response or of a failed read (ok false, output says why). A read that is refused or cannot run rejects instead; use Promise.allSettled to keep the other results of a batch."
	what  = "A TypeScript program that orchestrates the available external_* tools and returns a final value. Use Promise.all to batch calls; do arithmetic in JS. End with `return <value>`."
)

func Integration(log *slog.Logger) tool.Integration {
	return tool.Integration{
		Kind:    settings.Kind{Name: "codeMode", Title: "Code Mode", About: "Runs a short script inside the assistant, without network or credentials, that combines reads of the channel's other tools into one result. It has nothing to do with coding.", Ask: "Can you compare these tool results?"},
		Combine: func(reads tool.Reads) tool.Tool { return script(log, longest, reads) },
	}
}

func script(log *slog.Logger, limit time.Duration, reads tool.Reads) tool.Tool {
	functions, declared := declare(reads.Tools)
	return tool.New(tool.Spec{
		Name:        "execute_typescript",
		Short:       purpose,
		Description: strings.Join([]string{purpose, rules, declared, shape}, "\n\n"),
		Input:       schema.Object(schema.Need("code", schema.String(what))),
	}, func(ctx context.Context, r tool.Request, in struct{ Code string }) (tool.Result, error) {
		began := time.Now()
		var used diary
		ended, err := run(ctx, limit, in.Code, functions, func(ctx context.Context, call, name string, input json.RawMessage) (tool.Result, error) {
			result, err := reads.Call(ctx, r, call, name, input)
			used.add(name, err == nil && !result.Error)
			return result, err
		})
		var result tool.Result
		if err == nil {
			result, err = tool.JSON(ended)
		}
		if len(result.Text) > mostOutput {
			ended = failed(tooLarge)
			result, err = tool.JSON(ended)
		}
		result.Error = err != nil || !ended.Success
		log.Info("script ended", "run", r.Run, "outcome", ended.kind(), "calls", used.calls, "read", used.names(), "ms", time.Since(began).Milliseconds())
		return result, err
	})
}

var knownErrors = []string{"TimeoutError", "OutputLimitError", "SyntaxError", "RangeError", "TypeError", "ReferenceError"}

func (o *outcome) kind() string {
	switch {
	case o != nil && o.Success:
		return "success"
	case o != nil && o.Error != nil && slices.Contains(knownErrors, o.Error.Name):
		return o.Error.Name
	}
	return "Error"
}

var unnamed = regexp.MustCompile(`[^A-Za-z0-9_$]`)

func declare(tools []tool.Tool) (map[string]string, string) {
	functions := map[string]string{}
	declared := make([]string, len(tools))
	for i, t := range tools {
		name := "external_" + unnamed.ReplaceAllString(t.Name, "_")
		for functions[name] != "" {
			name += "_"
		}
		functions[name] = t.Name
		declared[i] = fmt.Sprintf("/** %s */\ndeclare function %s(input: %s): Promise<unknown>;", strings.ReplaceAll(t.Description, "*/", "* /"), name, t.Input.TypeScript())
	}
	return functions, strings.Join(declared, "\n\n")
}

type diary struct {
	mu    sync.Mutex
	calls int
	read  map[string]bool
}

func (d *diary) add(name string, read bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.calls++
	if read {
		if d.read == nil {
			d.read = map[string]bool{}
		}
		d.read[name] = true
	}
}

func (d *diary) names() []string { return slices.Sorted(maps.Keys(d.read)) }
