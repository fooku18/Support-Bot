package usage

import (
	"context"
	"encoding/json"
	"math"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"

	"lumi/internal/llm"
)

type Prices struct {
	HTTP     *http.Client
	Gateway  func(route string) (origin, key string)
	Regional bool
	mu       sync.Mutex
	lists    map[[2]string]*priceList
}

type priceList struct {
	rates  map[string]rates
	loaded time.Time
}

const (
	refresh     = 5 * time.Minute
	perSearch   = 10_000
	longGateway = 200_000
)

func (p *Prices) USD(ctx context.Context, m llm.Model, u llm.Usage) *float64 {
	r, known := standard(m.ID)
	if p.Regional && strings.HasPrefix(m.Route, "vertex-") && !samePrice.MatchString(m.ID) {
		r = r.times(1.1)
	}
	if origin, key := p.Gateway(m.Route); origin != "" {
		if own, ok := p.list(ctx, origin, key)[m.ID]; ok {
			r, known = own, true
		}
	}
	usd := r.usd(u)
	if !known || math.IsNaN(usd) {
		return nil
	}
	return &usd
}

func (p *Prices) list(ctx context.Context, origin, key string) map[string]rates {
	p.mu.Lock()
	defer p.mu.Unlock()
	at := [2]string{origin, key}
	l := p.lists[at]
	if l == nil {
		l = &priceList{}
		if p.lists == nil {
			p.lists = map[[2]string]*priceList{}
		}
		p.lists[at] = l
	}
	if time.Since(l.loaded) > refresh {
		l.loaded = time.Now()
		if fresh := p.load(ctx, origin, key); fresh != nil {
			l.rates = fresh
		}
	}
	return l.rates
}

type gatewayPrice struct {
	Input     *float64 `json:"input_cost_per_token"`
	Output    *float64 `json:"output_cost_per_token"`
	Read      *float64 `json:"cache_read_input_token_cost"`
	Write     *float64 `json:"cache_creation_input_token_cost"`
	LongInput *float64 `json:"input_cost_per_token_above_200k_tokens"`
	LongOut   *float64 `json:"output_cost_per_token_above_200k_tokens"`
	LongRead  *float64 `json:"cache_read_input_token_cost_above_200k_tokens"`
	LongWrite *float64 `json:"cache_creation_input_token_cost_above_200k_tokens"`
}

func (p *Prices) load(ctx context.Context, origin, key string) map[string]rates {
	ctx, cancel := context.WithTimeout(ctx, patience)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, origin+"/model/info?include_team_models=true", nil)
	if err != nil {
		return nil
	}
	req.Header.Set("Authorization", "Bearer "+key)
	client := *p.HTTP
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	res, err := client.Do(req)
	if err != nil {
		return nil
	}
	defer res.Body.Close()
	var body struct {
		Data []struct {
			Name   string                 `json:"model_name"`
			Info   gatewayPrice           `json:"model_info"`
			Params struct{ Model string } `json:"litellm_params"`
		}
	}
	if res.StatusCode != http.StatusOK || json.NewDecoder(res.Body).Decode(&body) != nil {
		return nil
	}
	out := map[string]rates{}
	for _, row := range body.Data {
		r := row.Info.rates()
		if row.Info.Input == nil && row.Info.Output == nil {
			var known bool
			if r, known = standard(row.Params.Model); !known {
				continue
			}
		}
		if before, twice := out[row.Name]; twice && !before.same(r) {
			r = unknown
		}
		out[row.Name] = r
	}
	return out
}

func (g gatewayPrice) rates() rates {
	million := func(v *float64) float64 {
		if v == nil || *v < 0 {
			return math.NaN()
		}
		return *v * 1e6
	}
	r := rates{input: million(g.Input), output: million(g.Output), read: million(g.Read), write: million(g.Write)}
	if g.LongInput != nil || g.LongOut != nil {
		r.over, r.long = longGateway, &rates{input: million(g.LongInput), output: million(g.LongOut), read: million(g.LongRead), write: million(g.LongWrite)}
	}
	return r
}

type rates struct {
	input, output, read, write float64
	over                       int
	long                       *rates
}

var unknown = rates{input: math.NaN(), output: math.NaN(), read: math.NaN(), write: math.NaN()}

func (r rates) times(factor float64) rates {
	r.input, r.output, r.read, r.write = r.input*factor, r.output*factor, r.read*factor, r.write*factor
	if r.long != nil {
		long := r.long.times(factor)
		r.long = &long
	}
	return r
}

func (r rates) same(other rates) bool {
	probe := llm.Usage{Input: 1_000, Output: 3_000, CacheRead: 5_000, CacheWrite: 7_000}
	return r.usd(probe) == other.usd(probe)
}

func (r rates) usd(u llm.Usage) float64 {
	if r.long != nil && u.Input+u.CacheRead+u.CacheWrite > r.over {
		return r.long.usd(u)
	}
	sum := float64(u.Searches * perSearch)
	for _, part := range []struct {
		tokens int
		rate   float64
	}{{u.Input, r.input}, {u.Output, r.output}, {u.CacheRead, r.read}, {u.CacheWrite, r.write}} {
		if part.tokens > 0 {
			sum += float64(part.tokens) * part.rate
		}
	}
	return sum / 1e6
}

var samePrice = regexp.MustCompile(`claude-(?:opus|sonnet)-4(?:-1)?(?:$|@|-\d{8})|gemini-2`)

var version = regexp.MustCompile(`(?:@[a-z0-9]+|-\d{8}|-\d{4}-\d{2}-\d{2})$`)

func standard(id string) (rates, bool) {
	id = version.ReplaceAllString(id[strings.LastIndex(id, "/")+1:], "")
	r, ok := listPrices[id]
	if ok && strings.HasPrefix(id, "gpt-") {
		r.over, r.long = 272_000, &rates{input: 2 * r.input, output: 1.5 * r.output, read: 2 * r.read, write: 2 * r.write}
	}
	return r, ok
}
