package legacy

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgtype"

	"lumi/internal/redact"
)

type step struct{ day, team, channel, user, run, route, model string }

var requestColumns = []string{"at", "purpose", "run_id", "team_id", "channel_id", "thread_ts", "user_id", "model_key", "route", "model", "effort", "outcome", "status", "duration_ms",
	"input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "searches", "usd"}

type request struct {
	step
	at               time.Time
	thread, outcome  string
	status, duration int64
	input, output    int64
	usd              *float64
}

func (r request) row() []any {
	var run pgtype.UUID
	if run.Scan(r.run) != nil {
		run = pgtype.UUID{}
	}
	return []any{r.at, "run", run, r.team, r.channel, r.thread, r.user, "", r.route, r.model, "", r.outcome, r.status, r.duration, r.input, r.output, int64(0), int64(0), 0, r.usd}
}

func (m *mover) takeRequests(ctx context.Context) error {
	prices, err := m.prices(ctx)
	if err != nil {
		return err
	}
	var total float64
	for _, some := range prices {
		for _, usd := range some {
			total += usd
		}
	}
	n, err := m.copy(ctx, "model_requests", requestColumns, `select day, coalesce(team_id, ''), coalesce(channel_id, ''), coalesce(requester_user_id, ''), coalesce(run_id, ''), route, model,
		completed_at, coalesce(root_ts, ''), outcome, status, duration_ms, coalesce(input_tokens, 0), coalesce(output_tokens, 0)
		from provider_requests where mode = 'answer' order by completed_at, id`, func(scan scanner) ([]any, error) {
		var r request
		var completed int64
		if err := scan(&r.day, &r.team, &r.channel, &r.user, &r.run, &r.route, &r.model, &completed, &r.thread, &r.outcome, &r.status, &r.duration, &r.input, &r.output); err != nil {
			return nil, err
		}
		r.at = moment(completed)
		priced := r.step
		priced.user = ""
		if waiting := prices[priced]; r.outcome == "completed" && len(waiting) > 0 {
			r.usd, prices[priced] = &waiting[0], waiting[1:]
		} else if r.status >= http.StatusBadRequest {
			r.usd = new(float64)
		}
		return r.row(), nil
	})
	if err != nil {
		return err
	}
	if n > 0 || total > 0 {
		m.comes("%s, together %.2f USD.", count(int(n), "model request", "model requests"), total)
	}
	if err := m.putPrices(ctx, prices); err != nil {
		return err
	}
	studio, err := m.number(ctx, "(select id from provider_requests where mode <> 'answer' union all select id from agent_step_estimates where mode <> 'answer') a")
	if studio > 0 {
		m.stays("%s of Mastra Studio: they did not count for the figures.", count(studio, "record", "records"))
	}
	return err
}

func (m *mover) prices(ctx context.Context) (map[step][]float64, error) {
	out := map[step][]float64{}
	err := m.each(ctx, "select day, coalesce(team_id, ''), coalesce(channel_id, ''), run_id, route, model, estimate_usd from agent_step_estimates where mode = 'answer' and estimate_usd is not null order by day, id", func(scan scanner) error {
		var s step
		var usd float64
		err := scan(&s.day, &s.team, &s.channel, &s.run, &s.route, &s.model, &usd)
		out[s] = append(out[s], usd)
		return err
	})
	return out, err
}

func (m *mover) putPrices(ctx context.Context, prices map[step][]float64) error {
	for _, s := range slices.SortedFunc(maps.Keys(prices), func(a, b step) int { return strings.Compare(a.day+a.run+a.model, b.day+b.run+b.model) }) {
		if len(prices[s]) == 0 {
			continue
		}
		at, err := time.Parse(time.DateOnly, s.day)
		if err != nil {
			return fmt.Errorf("the cost of the run %s: %w", s.run, err)
		}
		var usd float64
		for _, one := range prices[s] {
			usd += one
		}
		values := request{step: s, at: at, outcome: "completed", status: http.StatusOK, usd: &usd}.row()
		if err := m.put(ctx, "insert into model_requests ("+strings.Join(requestColumns, ", ")+") values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)", values...); err != nil {
			return err
		}
	}
	return nil
}

var internal = []string{
	"installation.token.read", "tool.secret.read", "tool.secret.refused", "tool.status", "mcp.token.read", "mcp.token.refused", "mcp.status", "mcp.status.refused",
	"config.initialize", "config.recompile", "config.sizeFallback", "costs.prune",
}

func (m *mover) takeChanges(ctx context.Context) error {
	skipped := 0
	n, err := m.copy(ctx, "audit", []string{"at", "actor", "action", "target", "detail"}, "select at, actor, action, target, detail_json from audit order by id", func(scan scanner) ([]any, error) {
		var at int64
		var who, what, target, detail string
		if err := scan(&at, &who, &what, &target, &detail); err != nil {
			return nil, err
		}
		if slices.Contains(internal, what) {
			skipped++
			return nil, nil
		}
		return []any{moment(at), who, what, target, document(detail)}, nil
	})
	if n > 0 {
		m.comes("%s in the record of changes.", count(int(n), "entry", "entries"))
	}
	if skipped > 0 {
		m.stays("%s in the record of changes that only the old services needed, such as which one read a credential.", count(skipped, "entry", "entries"))
	}
	return err
}

var nul = regexp.MustCompile(`\\\\|\\u0000`)

func document(raw string) []byte {
	decoder := json.NewDecoder(strings.NewReader(raw))
	decoder.UseNumber()
	var detail any
	if decoder.Decode(&detail) != nil {
		detail = map[string]any{"text": raw}
	}
	var out bytes.Buffer
	encoder := json.NewEncoder(&out)
	encoder.SetEscapeHTML(false)
	encoder.Encode(detail)
	return []byte(redact.Text(nul.ReplaceAllStringFunc(strings.TrimSpace(out.String()), func(found string) string {
		if found == `\u0000` {
			return ""
		}
		return found
	})))
}
