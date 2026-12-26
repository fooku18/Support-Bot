package fakegitlab

import (
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"

	"lumi/e2e/fakegit"
)

const (
	Host  = "gitlab.example.com"
	Token = "synthetic-gitlab-token"
	root  = "/api/v4/"
)

type Object = map[string]any

type Project struct {
	Data          Object
	FormerPath    string
	Hidden        bool
	NotMember     bool
	Files         map[string]map[string]string
	Issues        []Object
	MergeRequests []Object
	Commits       map[string][]Object
	Branches      []Object
	Tags          []Object
	Pipelines     []Object
	Jobs          []Object
	Deployments   []Object
	Logs          map[int]string
	Under         map[string][]Object
	talks         map[int][]*talk
	members       map[int]Object
}

func (p *Project) id() int { return p.Data["id"].(int) }

func (p *Project) path() string { return p.Data["path_with_namespace"].(string) }

func (p *Project) branch() string { return p.Data["default_branch"].(string) }

type Call struct {
	Method string
	Host   string
	Path   string
	Query  url.Values
	Token  string
}

type Fault struct {
	Status int
	Header map[string]string
	Body   string
}

type GitLab struct {
	mu       sync.Mutex
	token    string
	scopes   []string
	projects []*Project
	calls    []Call
	fault    func(c Call) *Fault
	lost     func(c Call, done bool) bool
	role     int
	git      *fakegit.Server
	uploads  []Upload
	commands []string
	notified []string
	users    []Object
	todos    []Object
	notes    int
	mux      *http.ServeMux
}

func New() *GitLab {
	g := &GitLab{token: Token, scopes: []string{"read_api"}, role: 30, mux: http.NewServeMux()}
	g.routes()
	g.writes()
	g.following()
	return g
}

func (g *GitLab) Add(p *Project) *Project {
	g.mu.Lock()
	defer g.mu.Unlock()
	p.Data = project(p.Data)
	g.projects = append(g.projects, p)
	return p
}

func (g *GitLab) SetToken(token string, scopes ...string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.token, g.scopes = token, scopes
}

func (g *GitLab) SetFault(f func(c Call) *Fault) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.fault = f
}

func (g *GitLab) Calls() []Call {
	g.mu.Lock()
	defer g.mu.Unlock()
	return slices.Clone(g.calls)
}

func (g *GitLab) Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if g.serveGit(w, r) {
			return
		}
		call := Call{r.Method, r.Host, r.URL.EscapedPath(), r.URL.Query(), r.Header.Get("PRIVATE-TOKEN")}
		if g.isLost(call, false) {
			panic(http.ErrAbortHandler)
		}
		answer := httptest.NewRecorder()
		g.serve(answer, r, call)
		if g.isLost(call, true) {
			panic(http.ErrAbortHandler)
		}
		maps.Copy(w.Header(), answer.Header())
		w.WriteHeader(answer.Code)
		w.Write(answer.Body.Bytes())
	})
}

func (g *GitLab) serve(w http.ResponseWriter, r *http.Request, call Call) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.calls = append(g.calls, call)
	w.Header().Set("Content-Type", "application/json")
	if g.fault != nil {
		if f := g.fault(call); f != nil {
			for k, v := range f.Header {
				w.Header().Set(k, v)
			}
			w.WriteHeader(f.Status)
			w.Write([]byte(f.Body))
			return
		}
	}
	if call.Token != g.token {
		refuse(w, 401, "401 Unauthorized")
		return
	}
	if !slices.Contains(g.scopes, "api") && (!slices.Contains(g.scopes, "read_api") || r.Method != http.MethodGet) {
		w.WriteHeader(403)
		json.NewEncoder(w).Encode(Object{"error": "insufficient_scope", "error_description": "The request requires higher privileges than provided by the access token.", "scope": "api read_api"})
		return
	}
	g.mux.ServeHTTP(w, r)
}

func (g *GitLab) isLost(call Call, done bool) bool {
	g.mu.Lock()
	lost := g.lost
	g.mu.Unlock()
	return lost != nil && lost(call, done)
}

func refuse(w http.ResponseWriter, status int, message any) {
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(Object{"message": message})
}

type request struct {
	http.ResponseWriter
	req     *http.Request
	query   url.Values
	project *Project
}

func (r *request) number(name string) int {
	n, _ := strconv.Atoi(r.req.PathValue(name))
	return n
}

func (r *request) missing(what string) { refuse(r, 404, "404 "+what+" Not Found") }

func (r *request) one(o Object) {
	json.NewEncoder(r).Encode(public(o))
}

func (r *request) page(rows []Object) {
	page, _ := strconv.Atoi(r.query.Get("page"))
	size, _ := strconv.Atoi(r.query.Get("per_page"))
	if page < 1 {
		page = 1
	}
	if size < 1 {
		size = 20
	}
	size = min(size, 100)
	from, to := min((page-1)*size, len(rows)), min(page*size, len(rows))
	head := r.Header()
	head.Set("X-Page", strconv.Itoa(page))
	head.Set("X-Per-Page", strconv.Itoa(size))
	head.Set("X-Next-Page", "")
	if to < len(rows) {
		head.Set("X-Next-Page", strconv.Itoa(page+1))
		next := maps.Clone(r.query)
		next.Set("page", strconv.Itoa(page+1))
		head.Set("Link", fmt.Sprintf(`<https://%s%s?%s>; rel="next"`, Host, r.req.URL.EscapedPath(), next.Encode()))
	}
	head.Set("X-Total", strconv.Itoa(len(rows)))
	out := []Object{}
	for _, row := range rows[from:to] {
		out = append(out, public(row))
	}
	json.NewEncoder(r).Encode(out)
}

func public(o Object) Object {
	out := maps.Clone(o)
	maps.DeleteFunc(out, func(name string, _ any) bool { return strings.HasPrefix(name, "_") })
	return out
}

func (g *GitLab) handle(method, pattern, params string, do func(r *request)) {
	allowed := strings.Fields(params + " page per_page")
	g.mux.HandleFunc(method+" "+root+pattern, func(w http.ResponseWriter, req *http.Request) {
		r := &request{ResponseWriter: w, req: req, query: req.URL.Query()}
		for name := range r.query {
			if !slices.Contains(allowed, name) {
				w.WriteHeader(400)
				json.NewEncoder(w).Encode(Object{"error": name + " is no parameter of this endpoint; GitLab would ignore it"})
				return
			}
		}
		if strings.HasPrefix(pattern, "projects/{project}") && !g.find(r) {
			return
		}
		do(r)
	})
}

func (g *GitLab) find(r *request) bool {
	wanted := r.req.PathValue("project")
	for _, p := range g.projects {
		if p.Hidden {
			continue
		}
		if wanted == strconv.Itoa(p.id()) || strings.EqualFold(wanted, p.path()) {
			r.project = p
			return true
		}
		if p.FormerPath != "" && strings.EqualFold(wanted, p.FormerPath) {
			if r.req.Method != http.MethodGet {
				refuse(r, 405, "Non GET methods are not allowed for moved projects")
				return false
			}
			_, rest, _ := strings.Cut(strings.TrimPrefix(r.req.URL.EscapedPath(), root+"projects/"), "/")
			to := strings.TrimSuffix(fmt.Sprintf("https://%s%sprojects/%d/%s", Host, root, p.id(), rest), "/")
			if r.req.URL.RawQuery != "" {
				to += "?" + r.req.URL.RawQuery
			}
			r.Header().Set("Location", to)
			refuse(r, 301, "This resource has been moved permanently to "+to)
			return false
		}
	}
	r.missing("Project")
	return false
}
