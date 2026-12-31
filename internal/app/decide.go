package app

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"strings"

	"lumi/internal/decide"
	"lumi/internal/llm"
	"lumi/internal/redact"
)

const (
	decideUsage = `lumi decide [-n 3] < cases.json
asks about each case n times, 1 to 20`
	mostTimes = 20
)

func readDecide(args []string) (times int, err error) {
	flags := flag.NewFlagSet("decide", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	flags.IntVar(&times, "n", 3, "")
	if err := flags.Parse(args); err != nil {
		return 0, fmt.Errorf("%w\n%s", err, decideUsage)
	}
	if flags.NArg() > 0 || times < 1 || times > mostTimes {
		return 0, errors.New(decideUsage)
	}
	return times, nil
}

func Decide(ctx context.Context, args []string, in io.Reader, out io.Writer) error {
	times, err := readDecide(args)
	if err != nil {
		return err
	}
	c, err := modelsFromEnvironment()
	if err != nil {
		return err
	}
	models, err := llm.Open(c.Models, c.DefaultModel, c.Connections, httpClient(), nil)
	if err != nil {
		return err
	}
	d, err := decider(c.ReplyModel, models)
	if err != nil {
		return err
	}
	set, err := decide.ReadCases(in)
	if err != nil {
		return err
	}
	results, limited := set.Try(ctx, d, times)
	if ctx.Err() != nil {
		return ctx.Err()
	}
	text, missed := decided(models.Model(c.ReplyModel), set, results, times)
	if _, err := io.WriteString(out, redact.Secrets(text)); err != nil {
		return err
	}
	if notMade, open := left(results); limited && open > 0 {
		return fmt.Errorf("the provider's limit of requests was reached (HTTP 429), %d of %s not made; repeat the run in a few minutes", notMade, count(len(results)*times, "call"))
	}
	if missed > 0 {
		return fmt.Errorf("%d of %s missed their verdict", missed, count(len(results), "case"))
	}
	return nil
}

func left(results []decide.Result) (notMade, open int) {
	for _, r := range results {
		notMade, open = notMade+r.NotMade, open+r.NotMade+r.Failed
	}
	return notMade, open
}

func decided(m llm.Model, set decide.Set, results []decide.Result, times int) (text string, missed int) {
	var replaced, cases, totals []string
	for _, prompt := range decide.Prompts {
		if _, ok := set.Prompts[prompt]; ok {
			replaced = append(replaced, prompt)
		}
		asked := 0
		var all decide.Result
		for _, r := range results {
			if r.Prompt != prompt {
				continue
			}
			asked++
			all.Right, all.Wrong, all.Failed, all.NotMade = all.Right+r.Right, all.Wrong+r.Wrong, all.Failed+r.Failed, all.NotMade+r.NotMade
			if r.Wrong+r.Failed == 0 {
				continue
			}
			line := fmt.Sprintf("%s %q: expected %s; %s", prompt, r.Name, r.Expected, counts(r))
			if r.Err != nil {
				line += ": " + r.Err.Error()
			}
			cases = append(cases, line)
		}
		if asked > 0 {
			totals = append(totals, fmt.Sprintf("%s: %s, %s: %s", prompt, count(asked, "case"), count(asked*times, "call"), counts(all)))
		}
	}
	if len(replaced) == 0 {
		replaced = []string{"none"}
	}
	missed = len(cases)
	if missed > 0 {
		cases = append(cases, "")
	}
	head := []string{fmt.Sprintf("Model: %s (%s, route %s), %s for each case", m.ID, m.Key, m.Route, count(times, "call")), "Replaced prompts: " + strings.Join(replaced, ", "), ""}
	return strings.Join(append(append(head, cases...), totals...), "\n") + "\n", missed
}

func counts(r decide.Result) string {
	text := fmt.Sprintf("%d right, %d wrong, %d failed", r.Right, r.Wrong, r.Failed)
	if r.NotMade > 0 {
		text += fmt.Sprintf(", %d not made", r.NotMade)
	}
	return text
}

func count(n int, of string) string {
	if n == 1 {
		return "1 " + of
	}
	return fmt.Sprintf("%d %ss", n, of)
}
