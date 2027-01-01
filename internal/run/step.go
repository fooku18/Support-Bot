package run

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"lumi/internal/access"
	"lumi/internal/llm"
	"lumi/internal/settings"
	"lumi/internal/tool"
	"lumi/internal/weblink"
)

func (e *Engine) offer(ctx context.Context, j *job) (tool.Offered, error) {
	all, err := e.offered(ctx, j.Run, j.channel)
	if err != nil {
		return tool.Offered{}, err
	}
	if !j.Apart() {
		if j.skills, err = settings.ActiveSkills(ctx, e.DB, j.TeamID, j.ChannelID); err != nil {
			return tool.Offered{}, err
		}
	}
	tools := slices.Clone(all.Tools)
	if len(j.skills) > 0 {
		tools = append(tools, skillLoader(j.skills))
	}
	if j.kind().Asks {
		tools = append(tools, e.askTool(j.stage.Coding))
	}
	if !j.MayChange() {
		tools = slices.DeleteFunc(tools, func(t tool.Tool) bool { return t.Changes || t.Writes && (j.before != "" || !t.Approved) })
	} else if j.Kind == Steer {
		tools = slices.DeleteFunc(tools, func(t tool.Tool) bool { return t.Writes && !t.Approved })
	}
	offered := tool.Discover(tools, j.messages())
	offered.System, offered.Searches = append(offered.System, all.System...), all.Searches
	return offered, nil
}

func (j *job) last() turn { return j.turns[len(j.turns)-1] }

func (e *Engine) callModel(ctx context.Context, j *job) error {
	if j.last().Role == llm.User && !j.secondTry() {
		if _, err := e.readCorrections(ctx, j); err != nil {
			return err
		}
	}
	limits := j.stage.Limits
	left := limits.Work - j.worked
	if j.Steps >= limits.Steps {
		return e.stop(ctx, j, fmt.Sprintf(noticeSteps, limits.Steps))
	}
	if left <= 0 {
		return e.stop(ctx, j, noticeTime)
	}
	request, err := e.request(ctx, j, left)
	if err != nil {
		return err
	}
	if _, err := e.Guard.DuringRun(ctx, j.Subject()); err != nil {
		return err
	}
	start := e.Now()
	limited, cancel := context.WithTimeout(ctx, left)
	reply, err := e.think(limited, j, request)
	cancel()
	took := e.Now().Sub(start)
	j.worked += took
	if e.Trace != nil {
		e.Trace(request, reply)
	}
	switch {
	case err == nil:
	case ctx.Err() == nil && errors.Is(err, context.DeadlineExceeded):
		return e.stop(ctx, j, noticeTime)
	case errors.Is(err, llm.ErrTooLong):
		return e.stop(ctx, j, noticeTooLong)
	default:
		return err
	}
	j.Steps++
	line := []any{"run", j.ID, "step", j.Steps, "model", j.model.Key, "stop", reply.Stop, "input", reply.Usage.Input, "output", reply.Usage.Output, "cache_read", reply.Usage.CacheRead, "cache_write", reply.Usage.CacheWrite, "ms", took.Milliseconds()}
	if reply.Sent.Known() {
		line = append(line, "tools_hash", reply.Sent.Tools, "system_hash", reply.Sent.System, "messages_hash", reply.Sent.Messages(), "tool_choice", reply.Sent.Choice)
		if j.sent.Known() {
			line = append(line, "prefix_same", reply.Sent.Extends(j.sent))
		}
	}
	j.sent = reply.Sent
	e.Log.Info("model step", line...)
	return e.take(ctx, j, turn{Message: llm.Message{Role: llm.Assistant, Blocks: reply.Blocks, Run: j.ID}, stop: reply.Stop}, took)
}

func (e *Engine) readCorrections(ctx context.Context, j *job) (read bool, err error) {
	t, guided, err := e.store.corrections(ctx, j.Run, len(j.turns))
	if err != nil || len(t.Blocks) == 0 {
		return false, err
	}
	e.Log.Info("corrections read", "run", j.ID, "count", len(t.Blocks))
	j.turns, j.Guided = append(j.turns, t), j.Guided || guided
	return true, nil
}

func (e *Engine) request(ctx context.Context, j *job, left time.Duration) (llm.Request, error) {
	offered, err := e.offer(ctx, j)
	if err != nil {
		return llm.Request{}, err
	}
	limits, again := j.stage.Limits, j.secondTry()
	r := llm.Request{
		System:   append(j.instructions(), offered.System...),
		Messages: withCurrentSkills(tool.WithLoads(j.messages()), j.skills),
		NoTools:  j.Steps == limits.Steps-1 || left < min(LastStepNeeds, limits.Work/2) || again,
		Effort:   j.Effort,
		For:      j.caller(),
	}
	if offered.Searches > 0 && j.model.WebSearch {
		r.System = append(r.System, fill(promptValues{}, "search"))
		private, err := e.store.private(ctx, j.ConversationID)
		if err != nil {
			return llm.Request{}, err
		}
		if !private {
			r.Searches = offered.Searches
		}
	}
	if again {
		r.Searches = 0
	}
	r.Tools, r.Findable = definitions(offered.Tools), definitions(offered.Findable)
	if j.last().Role == llm.User && !again {
		r.Messages = append(r.Messages, j.notes(r.NoTools)...)
	}
	return r, nil
}

func definitions(tools []tool.Tool) []llm.ToolDef {
	var out []llm.ToolDef
	for _, t := range tools {
		out = append(out, llm.ToolDef{Name: t.Name, Description: t.Description, Input: t.Input})
	}
	return out
}

func (e *Engine) take(ctx context.Context, j *job, t turn, took time.Duration) error {
	calls, limits := len(calls(t)), j.stage.Limits
	if calls == 0 && t.stop == llm.StopCalls {
		t.stop = llm.StopEnd
	}
	if t.stop == llm.StopEnd && j.last().Role == llm.User && !j.secondTry() && j.Steps < limits.Steps && limits.Work-j.worked >= max(LastStepNeeds, took) {
		if read, err := e.readCorrections(ctx, j); read || err != nil {
			j.cut = 0
			return err
		}
	}
	switch {
	case t.stop == llm.StopLength && j.cut < lengthRetries && j.Steps < limits.Steps && !j.secondTry():
		j.cut++
		return nil
	case len(t.Blocks) == 0, t.stop == llm.StopLength, t.stop == llm.StopRefuse, calls > 0 && (t.stop != llm.StopCalls || j.secondTry()):
		return e.conclude(ctx, j, t)
	}
	if err := e.store.step(ctx, j.Run, len(j.turns), t); err != nil {
		return err
	}
	j.turns, j.cut = append(j.turns, t), 0
	return nil
}

func calls(t turn) []llm.Block {
	var out []llm.Block
	for _, b := range t.Blocks {
		if b.Kind == llm.Call {
			out = append(out, b)
		}
	}
	return out
}

func (j *job) key(call llm.Block) string { return keyOf(len(j.turns)-1, call.ID) }

func answerTo(call llm.Block, r tool.Result) llm.Block {
	return llm.Block{Kind: llm.Result, ID: call.ID, Name: call.Name, Text: r.Text, Error: r.Error}
}

func (e *Engine) callTools(ctx context.Context, j *job, last turn) error {
	known, err := e.store.results(ctx, j.ID)
	if err != nil {
		return err
	}
	answer := turn{Message: llm.Message{Role: llm.User, Run: j.ID}}
	var images []llm.Block
	for _, call := range calls(last) {
		key := j.key(call)
		result, ok := known[key]
		if !ok {
			start := e.Now()
			result, err = e.callTool(ctx, j, call, key, j.stage.Limits.Work-j.worked)
			j.worked += e.Now().Sub(start)
			if err != nil {
				return err
			}
			if result.Ask != nil {
				asked, err := e.store.ask(ctx, j.Run, key, *result.Ask)
				if err != nil {
					return err
				}
				if asked {
					j.State = stateAsking
					return nil
				}
				result = tool.Result{Text: occupied, Error: true}
			}
			if err := e.store.saveResult(ctx, j.ID, key, result); err != nil {
				return err
			}
		}
		answer.Blocks = append(answer.Blocks, answerTo(call, result))
		images = append(images, result.Images...)
	}
	answer.Blocks = append(answer.Blocks, images...)
	if err := e.store.step(ctx, j.Run, len(j.turns), answer); err != nil {
		return err
	}
	j.turns = append(j.turns, answer)
	return nil
}

func (e *Engine) callTool(ctx context.Context, j *job, call llm.Block, key string, left time.Duration) (tool.Result, error) {
	if call.Error {
		return tool.Result{Text: "The call was not made: its input was not valid JSON.", Error: true}, nil
	}
	offered, err := e.offer(ctx, j)
	if err != nil {
		return tool.Result{}, err
	}
	asked, err := e.store.question(ctx, j.ID, key)
	if err != nil {
		return tool.Result{}, err
	}
	if a := asked.Answer; a != nil && !a.Pressed && !access.IsBot(a.By) {
		if err := weblink.Keep(ctx, e.DB, j.ConversationID, a.Text); err != nil {
			return tool.Result{}, err
		}
	}
	steered := false
	if call.Name == askUser {
		if steered, err = e.store.steered(ctx, j.ConversationID); err != nil {
			return tool.Result{}, err
		}
	}
	e.calling(ctx, j.Run, call)
	if asked.Answer != nil {
		e.showAnswer(ctx, j.Run, asked)
	}
	return e.tools.Call(ctx, offered.Tools, call.Name, tool.Request{
		Subject: j.Subject(), Run: j.ID, Conversation: j.ConversationID, Call: key, Input: call.Input, Asked: asked.Question, Answer: asked.Answer, Left: left, InReach: offered.InReach, MayAsk: j.mayAsk(), Steered: steered,
	})
}

func (e *Engine) conclude(ctx context.Context, j *job, last turn) error {
	text := answerText(last)
	if j.silent(last) {
		ended, err := e.store.endSilently(ctx, j.Run)
		if err != nil {
			return err
		}
		if ended {
			j.State = stateDone
			return nil
		}
		text = ""
	}
	switch {
	case last.stop == llm.StopLength:
		return e.stop(ctx, j, noticeLength)
	case last.stop == llm.StopRefuse:
		j.declined = true
		return e.stop(ctx, j, noticeRefused)
	case j.secondTry() && len(calls(last)) > 0:
		return e.stop(ctx, j, noticeEmpty)
	case last.stop != llm.StopEnd || strings.TrimSpace(text) == "":
		return e.stop(ctx, j, noticeEmpty)
	}
	if sent, err := e.sendBack(ctx, j, last, text); sent || err != nil {
		return err
	}
	return e.finish(ctx, j, outcomeAnswer, text)
}
