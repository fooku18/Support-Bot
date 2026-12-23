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
	all, err := e.Offer(ctx, j.Run, j.channel)
	if err != nil {
		return tool.Offered{}, err
	}
	if j.skills, err = settings.ActiveSkills(ctx, e.DB, j.TeamID, j.ChannelID); err != nil {
		return tool.Offered{}, err
	}
	tools := slices.Clone(all.Tools)
	if len(j.skills) > 0 {
		tools = append(tools, skillLoader(j.skills))
	}
	if j.kind().Asks {
		tools = append(tools, e.ask)
	}
	if j.Unattended() {
		tools = append(tools, staySilent())
	}
	if !j.MayChange() {
		tools = slices.DeleteFunc(tools, func(t tool.Tool) bool { return t.Writes || t.Changes })
	}
	offered := tool.Discover(tools, j.messages())
	offered.System, offered.Searches = append(offered.System, all.System...), all.Searches
	j.searched = all.Searched
	return offered, nil
}

func (j *job) last() turn { return j.turns[len(j.turns)-1] }

func (e *Engine) callModel(ctx context.Context, j *job) error {
	if j.last().Role == llm.User {
		if err := e.readCorrections(ctx, j); err != nil {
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
	if _, err := e.permitted(ctx, j.Subject()); err != nil {
		return err
	}
	start := e.Now()
	limited, cancel := context.WithTimeout(ctx, left)
	reply, err := e.think(limited, j, request)
	cancel()
	took := e.Now().Sub(start)
	j.worked += took
	switch {
	case err == nil:
	case ctx.Err() == nil && errors.Is(err, context.DeadlineExceeded):
		return e.stop(ctx, j, noticeTime)
	case errors.Is(err, llm.ErrTooLong):
		return e.stop(ctx, j, noticeTooLong)
	default:
		return err
	}
	if reply.Usage.Searches > 0 && j.searched != nil {
		j.searched(ctx)
	}
	j.Steps++
	e.Log.Info("model step", "run", j.ID, "step", j.Steps, "model", j.model.Key, "stop", reply.Stop, "input", reply.Usage.Input, "output", reply.Usage.Output, "cache_read", reply.Usage.CacheRead, "cache_write", reply.Usage.CacheWrite, "ms", took.Milliseconds())
	return e.take(ctx, j, turn{Message: llm.Message{Role: llm.Assistant, Blocks: reply.Blocks, Run: j.ID}, stop: reply.Stop})
}

func (e *Engine) readCorrections(ctx context.Context, j *job) error {
	t, err := e.store.corrections(ctx, j.Run, len(j.turns))
	if err != nil || len(t.Blocks) == 0 {
		return err
	}
	e.Log.Info("corrections read", "run", j.ID, "count", len(t.Blocks))
	j.turns = append(j.turns, t)
	return nil
}

func (e *Engine) request(ctx context.Context, j *job, left time.Duration) (llm.Request, error) {
	offered, err := e.offer(ctx, j)
	if err != nil {
		return llm.Request{}, err
	}
	limits := j.stage.Limits
	r := llm.Request{
		System:   append(j.instructions(), offered.System...),
		Messages: withCurrentSkills(j.messages(), j.skills),
		NoTools:  j.Steps == limits.Steps-1 || left < min(lastStepNeeds, limits.Work/2),
		Effort:   j.Effort,
		For:      llm.Caller{Purpose: "run", Run: j.ID, Team: j.TeamID, Channel: j.ChannelID, Thread: j.ThreadTS, User: j.UserID},
	}
	if offered.Searches > 0 {
		private, err := e.store.private(ctx, j.ConversationID)
		if err != nil {
			return llm.Request{}, err
		}
		if !private {
			r.Searches = offered.Searches
		}
	}
	for _, t := range offered.Tools {
		r.Tools = append(r.Tools, llm.ToolDef{Name: t.Name, Description: t.Description, Input: t.Input})
	}
	if j.last().Role == llm.User {
		r.Messages = append(r.Messages, j.notes(r.NoTools)...)
	}
	return r, nil
}

func (e *Engine) take(ctx context.Context, j *job, t turn) error {
	calls := len(calls(t))
	if calls == 0 && t.stop == llm.StopCalls {
		t.stop = llm.StopEnd
	}
	switch {
	case t.stop == llm.StopLength && j.cut < lengthRetries && j.Steps < j.stage.Limits.Steps:
		j.cut++
		return nil
	case len(t.Blocks) == 0, t.stop == llm.StopLength, t.stop == llm.StopRefuse, calls > 0 && t.stop != llm.StopCalls:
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
	start := e.Now()
	for _, call := range calls(last) {
		key := j.key(call)
		result, ok := known[key]
		if !ok {
			if result, err = e.callTool(ctx, j, call, key, j.stage.Limits.Work-j.worked-e.Now().Sub(start)); err != nil {
				return err
			}
			if result.Ask != nil {
				j.worked += e.Now().Sub(start)
				start = e.Now()
				asked, err := e.store.ask(ctx, j.Run, key, *result.Ask)
				if err != nil {
					return err
				}
				if asked {
					j.State = stateAsking
					e.observer(j.Run).Ended(ctx, j.Run)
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
	j.worked += e.Now().Sub(start)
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
	if _, err := e.permitted(ctx, j.Subject()); err != nil {
		return tool.Result{}, err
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
	e.observer(j.Run).Calling(ctx, j.Run, call)
	result, err := e.Dispatcher.Call(ctx, offered.Tools, call.Name, tool.Request{
		Subject: j.Subject(), Run: j.ID, Conversation: j.ConversationID, Call: key, Input: call.Input, Answer: asked.Answer, Frozen: asked.Question.Frozen, Left: left, InReach: offered.InReach, MayAsk: j.mayAsk(),
	})
	if err == nil && asked.Answer != nil {
		e.showAnswer(ctx, j.Run, asked)
	}
	return result, err
}

func (e *Engine) conclude(ctx context.Context, j *job, last turn) error {
	text := llm.JoinText(last.Blocks)
	if j.silent(last) {
		ended, err := e.store.endSilently(ctx, j.Run)
		if err != nil {
			return err
		}
		if ended {
			e.Log.Info("run ended silently", "run", j.ID, "trigger", j.Origin)
			j.State = stateDone
			return nil
		}
	}
	switch {
	case last.stop == llm.StopLength:
		return e.stop(ctx, j, noticeLength)
	case last.stop == llm.StopRefuse:
		j.declined = true
		return e.stop(ctx, j, noticeRefused)
	case last.stop != llm.StopEnd || strings.TrimSpace(text) == "":
		return e.stop(ctx, j, noticeEmpty)
	}
	return e.finish(ctx, j, outcomeAnswer, text)
}
