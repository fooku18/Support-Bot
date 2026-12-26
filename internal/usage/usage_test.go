package usage_test

import (
	"bytes"
	"context"
	"io"
	"log/slog"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"lumi/internal/db"
	"lumi/internal/db/dbtest"
	"lumi/internal/llm"
	"lumi/internal/spec"
	"lumi/internal/usage"
)

type provider func(ctx context.Context) (llm.Reply, error)

func (p provider) Send(ctx context.Context, _ llm.Model, _ llm.Request) (llm.Reply, error) {
	return p(ctx)
}

const catalog = `[{"key":"opus","route":"fake","model":"claude-opus-5-6"}]`

type row struct {
	Purpose, Run, Team, Channel, Thread, User, Key, Route, Model, Effort, Outcome string
	Status, Input, Output, Read, Write, Searches                                  int
	MS                                                                            int64
	USD                                                                           *float64
}

func rows(t *testing.T, d *db.DB) []row {
	t.Helper()
	got, err := db.All[row](t.Context(), d, `select purpose, coalesce(run_id::text, '') as run, team_id as team, channel_id as channel, thread_ts as thread, user_id as "user", model_key as key, route, model, effort, outcome,
		status, input_tokens as input, output_tokens as output, cache_read_tokens as read, cache_write_tokens as write, searches, duration_ms as ms, usd from model_requests order by id`)
	if err != nil {
		t.Fatal(err)
	}
	return got
}

func list(string) (string, string) { return "", "" }

func TestEveryRequestLeavesARow(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-18", "MDL-19")
	d := dbtest.New(t)
	step := 0
	stopped, stop := context.WithCancel(t.Context())
	defer stop()
	models, err := llm.NewCatalog(catalog, "opus", map[string]llm.Provider{"fake": provider(func(ctx context.Context) (llm.Reply, error) {
		switch step++; step {
		case 1:
			return llm.Reply{Usage: llm.Usage{Input: 7}}, &llm.Failure{Reason: "the answer broke off", Retry: true}
		case 2:
			return llm.Reply{Stop: llm.StopEnd, Blocks: []llm.Block{{Kind: llm.Text, Text: `{"a":1}`}}, Usage: llm.Usage{Input: 1_000_000, Output: 100_000, CacheRead: 2_000_000, CacheWrite: 10_000, Searches: 3}}, nil
		case 3:
			return llm.Reply{}, &llm.Failure{Status: 400, Reason: "no"}
		case 4:
			time.Sleep(20 * time.Millisecond)
			stop()
			<-ctx.Done()
			return llm.Reply{}, &llm.Failure{Reason: "no connection", Retry: true}
		}
		return llm.Reply{Stop: llm.StopEnd, Blocks: []llm.Block{{Kind: llm.Text, Text: `{"a":1}`}}, Usage: llm.Usage{Input: 5}}, nil
	})}, func(llm.Model, int, *llm.Failure, time.Duration) {})
	if err != nil {
		t.Fatal(err)
	}
	models.Record = (&usage.Store{DB: d, Prices: &usage.Prices{HTTP: http.DefaultClient, Gateway: list}, Log: slog.New(slog.DiscardHandler)}).Record
	run := "00000000-0000-4000-8000-000000000001"
	r := llm.Request{Effort: "high", Messages: []llm.Message{{Role: llm.User, Blocks: []llm.Block{{Kind: llm.Text, Text: "go"}}}},
		For: llm.Caller{Purpose: "run", Run: run, Team: "T0123456789", Channel: "C0123456789", Thread: "1.1", User: "U0123456789"}}
	if _, err := models.Send(t.Context(), models.Model(""), r); err != nil {
		t.Fatal(err)
	}
	if _, err := models.Send(t.Context(), models.Model(""), r); err == nil {
		t.Fatal("a refused request passed")
	}
	if _, err := models.Send(stopped, models.Model(""), r); err == nil {
		t.Fatal("an interrupted request passed")
	}
	if _, err := models.Ask(t.Context(), models.Model(""), llm.Request{For: llm.Caller{Purpose: "decide"}}); err != nil {
		t.Fatal(err)
	}
	got := rows(t, d)
	if len(got) != 5 {
		t.Fatalf("%d rows: %+v", len(got), got)
	}
	whole := row{Purpose: "run", Run: run, Team: "T0123456789", Channel: "C0123456789", Thread: "1.1", User: "U0123456789", Key: "opus", Route: "fake", Model: "claude-opus-5-6", Effort: "high",
		Outcome: "completed", Status: 200, Input: 1_000_000, Output: 100_000, Read: 2_000_000, Write: 10_000, Searches: 3}
	usd := got[1].USD
	got[1].USD, got[1].MS = nil, 0
	if got[1] != whole || usd == nil || math.Abs(*usd-(4+2+0.4+0.05+0.03)) > 1e-9 {
		t.Errorf("row %+v for %v", got[1], usd)
	}
	if got[0].Outcome != "failed" || got[0].Status != 0 || got[0].Input != 7 {
		t.Errorf("broken off: %+v", got[0])
	}
	if got[2].Outcome != "failed" || got[2].Status != 400 || got[2].USD == nil || *got[2].USD != 0 {
		t.Errorf("refused: %+v", got[2])
	}
	if got[3].Outcome != "interrupted" || got[3].USD != nil || got[3].MS < 20 {
		t.Errorf("interrupted: %+v", got[3])
	}
	if got[4].Purpose != "decide" || got[4].Run != "" || got[4].Effort != "low" {
		t.Errorf("outside a run: %+v", got[4])
	}
}

func TestLostRowIsLogged(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-20")
	d := dbtest.New(t)
	if _, err := d.Exec(t.Context(), "drop table model_requests"); err != nil {
		t.Fatal(err)
	}
	var log bytes.Buffer
	models, err := llm.NewCatalog(catalog, "opus", map[string]llm.Provider{"fake": provider(func(context.Context) (llm.Reply, error) {
		return llm.Reply{Stop: llm.StopEnd, Blocks: []llm.Block{{Kind: llm.Text, Text: "fine"}}, Usage: llm.Usage{Input: 77}}, nil
	})}, func(llm.Model, int, *llm.Failure, time.Duration) {})
	if err != nil {
		t.Fatal(err)
	}
	models.Record = (&usage.Store{DB: d, Prices: &usage.Prices{HTTP: http.DefaultClient, Gateway: list}, Log: slog.New(slog.NewTextHandler(&log, nil))}).Record
	reply, err := models.Send(t.Context(), models.Model(""), llm.Request{Messages: []llm.Message{{Role: llm.User, Blocks: []llm.Block{{Kind: llm.Text, Text: "go"}}}}})
	if err != nil || reply.Text() != "fine" {
		t.Fatalf("%+v %v", reply, err)
	}
	if !strings.Contains(log.String(), "missing in the usage records") || !strings.Contains(log.String(), "input=77") {
		t.Fatalf("log: %s", log.String())
	}
}

type transport struct{ handler http.Handler }

func (t transport) RoundTrip(r *http.Request) (*http.Response, error) {
	w := httptest.NewRecorder()
	t.handler.ServeHTTP(w, r)
	return w.Result(), nil
}

func TestPrices(t *testing.T) {
	spec.Covers(t, "MDL-19")
	synctest.Test(t, func(t *testing.T) {
		answer, status, asked := `{"data":[
			{"model_name":"house-model","model_info":{"input_cost_per_token":3e-6,"output_cost_per_token":6e-6,"input_cost_per_token_above_200k_tokens":7e-6,"output_cost_per_token_above_200k_tokens":8e-6}},
			{"model_name":"alias","model_info":{"input_cost_per_token":null},"litellm_params":{"model":"vertex_ai/claude-sonnet-5-6@default"}},
			{"model_name":"two-prices","model_info":{"input_cost_per_token":1e-6,"output_cost_per_token":1e-6}},
			{"model_name":"two-prices","model_info":{"input_cost_per_token":2e-6,"output_cost_per_token":1e-6}}]}`, 200, 0
		handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			asked++
			if r.URL.String() != "https://gateway.example.com/model/info?include_team_models=true" || r.Header.Get("Authorization") != "Bearer k" {
				t.Errorf("asked %s with %v", r.URL, r.Header)
			}
			w.WriteHeader(status)
			io.WriteString(w, answer)
		})
		prices := &usage.Prices{HTTP: &http.Client{Transport: transport{handler}}, Gateway: func(route string) (string, string) {
			if route == "anthropic" {
				return "https://gateway.example.com", "k"
			}
			return "", ""
		}}
		million := llm.Usage{Input: 1_000_000}
		check := func(route, model string, u llm.Usage, want float64) {
			t.Helper()
			got := prices.USD(t.Context(), llm.Model{Route: route, ID: model}, u)
			if (got == nil) != (want < 0) || (got != nil && math.Abs(*got-want) > 1e-9) {
				t.Errorf("%s with %+v: %v, want %v", model, u, got, want)
			}
		}
		check("anthropic", "house-model", llm.Usage{Input: 100_000, Output: 10_000}, 0.36)
		check("anthropic", "house-model", llm.Usage{Input: 200_001, Output: 10_000}, 1.480007)
		check("anthropic", "house-model", llm.Usage{Input: 1, CacheRead: 1}, -1)
		check("anthropic", "alias", million, 2)
		check("anthropic", "two-prices", million, -1)
		check("anthropic", "vertex_ai/claude-opus-5-6", million, 4)
		check("anthropic", "unheard-of", million, -1)
		if asked != 1 {
			t.Errorf("the gateway was asked %d times within a minute", asked)
		}
		answer = strings.Replace(answer, "3e-6", "4e-6", 1)
		time.Sleep(6 * time.Minute)
		check("anthropic", "house-model", llm.Usage{Input: 100_000}, 0.4)
		status = 500
		time.Sleep(6 * time.Minute)
		check("anthropic", "house-model", llm.Usage{Input: 100_000}, 0.4)
		if asked != 3 {
			t.Errorf("the gateway was asked %d times, want 3", asked)
		}
		check("openai", "house-model", million, -1)
		check("openai", "gpt-6.2-sol", llm.Usage{Input: 272_000, Output: 1_000_000}, 10.544)
		check("openai", "gpt-6.2-sol", llm.Usage{Input: 200_000, CacheRead: 100_000, Output: 1_000_000}, 15.82)
		check("vertex-claude", "claude-opus-4-5@20251101", llm.Usage{Searches: 2}, 0.02)
		check("anthropic", "claude-haiku-5-5", million, 0.5)
		check("vertex-gemini", "gemini-2.5-pro", llm.Usage{Input: 100_000}, 0.125)
		check("vertex-gemini", "gemini-helium", million, 1.5)
		prices.Regional = true
		check("vertex-claude", "claude-opus-5-6", million, 4.4)
		check("vertex-claude", "claude-opus-5-6", llm.Usage{Output: 1_000_000, Searches: 2}, 22.02)
		check("vertex-claude", "claude-haiku-5-5", million, 0.55)
		check("vertex-claude", "claude-opus-4-1@20250805", million, 15)
		check("vertex-gemini", "gemini-3.8-flash", million, 1.65)
		check("vertex-gemini", "gemini-2.5-flash", million, 0.3)
		check("anthropic", "vertex_ai/claude-opus-5-6", million, 4)
	})
}

func TestAGatewayHasAPriceListForEachKey(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "MDL-19")
	prices := &usage.Prices{HTTP: &http.Client{Transport: transport{http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		io.WriteString(w, `{"data":[{"model_name":"house-`+key+`","model_info":{"input_cost_per_token":3e-6,"output_cost_per_token":6e-6}}]}`)
	})}}, Gateway: func(route string) (string, string) { return "https://gateway.example.com", "of-" + route }}
	for _, route := range []string{"anthropic", "openai"} {
		if usd := prices.USD(t.Context(), llm.Model{Route: route, ID: "house-of-" + route}, llm.Usage{Input: 1_000_000}); usd == nil || math.Abs(*usd-3) > 1e-9 {
			t.Errorf("a model that only the key of %s may use costs %v", route, usd)
		}
	}
}
