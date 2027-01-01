package fakegitlab

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"lumi/e2e/fakegit"
)

const Bot = 77

var (
	quickAction = regexp.MustCompile(`(?m)^/(merge|close|reopen|approve|draft|ready|assign|label|target_branch|rebase)\b.*$`)
	fullCommit  = regexp.MustCompile(`^[0-9a-f]{40}$`)
)

type Upload struct {
	Project int
	Name    string
	Data    []byte
}

func (g *GitLab) Host(git *fakegit.Server) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.git = git
	g.token, g.scopes = fakegit.Password, []string{"api"}
}

func (g *GitLab) refs(r *request) {
	sha := r.req.PathValue("sha")
	if g.git == nil || !fullCommit.MatchString(sha) || g.git.In(r.project.path(), "git cat-file -t "+sha+" 2>/dev/null || true") != "commit" {
		r.missing("Commit")
		return
	}
	var rows []Object
	for _, kind := range [][2]string{{"branch", "refs/heads"}, {"tag", "refs/tags"}} {
		if wanted := r.query.Get("type"); wanted != "" && wanted != "all" && wanted != kind[0] {
			continue
		}
		for _, name := range strings.Fields(g.git.In(r.project.path(), "git for-each-ref --contains "+sha+" --format='%(refname:strip=2)' "+kind[1])) {
			rows = append(rows, Object{"type": kind[0], "name": name})
		}
	}
	r.page(rows)
}

func (g *GitLab) SetLost(f func(c Call, done bool) bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.lost = f
}

func (g *GitLab) SetRole(level int) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.role = level
}

func (g *GitLab) Uploads() []Upload {
	g.mu.Lock()
	defer g.mu.Unlock()
	return slices.Clone(g.uploads)
}

func (g *GitLab) Commands() []string {
	g.mu.Lock()
	defer g.mu.Unlock()
	return slices.Clone(g.commands)
}

func (g *GitLab) Edit(p *Project, number int, change Object) {
	g.mu.Lock()
	defer g.mu.Unlock()
	for _, m := range p.MergeRequests {
		if m["iid"] == number {
			g.save(m, change)
		}
	}
}

func (g *GitLab) Move(p *Project, path string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.git.Move(p.path(), path)
	p.FormerPath, p.Data["path_with_namespace"] = p.path(), path
}

func (g *GitLab) Project(path string) *Project {
	g.mu.Lock()
	defer g.mu.Unlock()
	i := slices.IndexFunc(g.projects, func(p *Project) bool { return p.path() == path })
	return g.projects[i]
}

func (g *GitLab) Hide(p *Project, hidden bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	p.Hidden = hidden
}

func (g *GitLab) Forget(p *Project) {
	g.mu.Lock()
	defer g.mu.Unlock()
	p.MergeRequests = nil
}

func (g *GitLab) Requests(p *Project) []Object {
	g.mu.Lock()
	defer g.mu.Unlock()
	var out []Object
	for _, m := range p.MergeRequests {
		out = append(out, public(m))
	}
	return out
}

func (g *GitLab) save(m, change Object) {
	for name, value := range change {
		m[name] = value
	}
	title := strings.ToLower(text(m, "title"))
	m["draft"] = strings.HasPrefix(title, "draft:") || strings.HasPrefix(title, "[draft]")
	version, _ := m["lock_version"].(int)
	m["lock_version"] = version + 1
	if _, given := change["updated_at"]; !given {
		m["updated_at"] = now()
	}
}

func (r *request) body() (in Object, ok bool) {
	if err := json.NewDecoder(r.req.Body).Decode(&in); err != nil {
		refuse(r, 400, "400 Bad request")
		return nil, false
	}
	return in, true
}

func (g *GitLab) writes() {
	const inProject = "projects/{project}/"
	g.handle("GET", "user", "", func(r *request) {
		r.one(with(Person(Bot, "lumi-bot"), Object{"name": "Lumi", "commit_email": "lumi@example.com", "public_email": nil, "email": "private@example.com"}))
	})
	g.handle("GET", "personal_access_tokens/self", "", func(r *request) {
		r.one(Object{"id": 5, "name": "lumi", "revoked": false, "scopes": g.scopes, "user_id": Bot, "active": true, "expires_at": "2027-01-01"})
	})
	g.handle("GET", inProject+"members/all/{user}", "", func(r *request) {
		if member := r.project.members[r.number("user")]; member != nil {
			r.one(member)
			return
		}
		if g.role == 0 || r.number("user") != Bot {
			refuse(r, 404, "404 Not found")
			return
		}
		r.one(with(Person(Bot, "lumi-bot"), Object{"access_level": g.role, "expires_at": nil}))
	})
	g.handle("POST", inProject+"merge_requests", "", func(r *request) {
		in, ok := r.body()
		if !ok {
			return
		}
		p, source, target := r.project, text(in, "source_branch"), text(in, "target_branch")
		head := g.git.Head(p.path(), source)
		for _, m := range p.MergeRequests {
			if text(m, "source_branch") == source && text(m, "target_branch") == target && text(m, "state") == "opened" {
				refuse(r, 409, []string{fmt.Sprintf("Another open merge request already exists for this source branch: !%v", m["iid"])})
				return
			}
		}
		if g.role < 30 || head == "" || g.git.Head(p.path(), target) == "" {
			refuse(r, 403, "403 Forbidden")
			return
		}
		g.described(in, "description")
		number := len(p.MergeRequests) + 1
		m := MergeRequest(Object{"iid": number, "project_id": p.id(), "source_project_id": p.id(), "target_project_id": p.id(), "source_branch": source, "target_branch": target, "sha": head, "force_remove_source_branch": in["remove_source_branch"],
			"author": Person(Bot, "lumi-bot"), "closed_by": nil, "web_url": fmt.Sprintf("https://%s/%s/-/merge_requests/%d", Host, p.path(), number)})
		g.save(m, Object{"title": in["title"], "description": in["description"]})
		p.MergeRequests = append(p.MergeRequests, m)
		r.WriteHeader(201)
		r.one(m)
	})
	g.handle("PUT", inProject+"merge_requests/{iid}", "", func(r *request) {
		in, ok := r.body()
		if !ok {
			return
		}
		i := slices.IndexFunc(r.project.MergeRequests, func(m Object) bool { return m["iid"] == r.number("iid") })
		if i < 0 {
			refuse(r, 404, "404 Not found")
			return
		}
		m := r.project.MergeRequests[i]
		if lock, given := in["lock_version"]; given && lock != float64(m["lock_version"].(int)) {
			refuse(r, 409, "409 Conflict")
			return
		}
		delete(in, "lock_version")
		switch event := text(in, "state_event"); {
		case event == "close" && m["state"] == "opened":
			in["state"], in["closed_by"] = "closed", Person(Bot, "lumi-bot")
		case event == "reopen" && m["state"] == "closed":
			in["state"], in["closed_by"] = "opened", nil
		}
		delete(in, "state_event")
		if ids, given := in["reviewer_ids"]; given {
			in["reviewers"] = g.reviewers(r.project, ids)
			delete(in, "reviewer_ids")
		}
		g.described(in, "description")
		g.save(m, in)
		r.one(m)
	})
	g.handle("POST", inProject+"uploads", "", func(r *request) {
		file, head, err := r.req.FormFile("file")
		if err != nil {
			refuse(r, 400, "400 Bad request")
			return
		}
		data, _ := io.ReadAll(file)
		g.uploads = append(g.uploads, Upload{r.project.id(), head.Filename, data})
		at := fmt.Sprintf("/uploads/%032d/%s", len(g.uploads), head.Filename)
		r.WriteHeader(201)
		r.one(Object{"id": len(g.uploads), "alt": strings.TrimSuffix(head.Filename, ".png"), "url": at, "full_path": "/-/project/" + strconv.Itoa(r.project.id()) + at, "markdown": "![" + head.Filename + "](" + at + ")"})
	})
}

func (g *GitLab) serveGit(w http.ResponseWriter, r *http.Request) bool {
	if g.git == nil || !strings.Contains(r.URL.Path, ".git/") {
		return false
	}
	g.git.ServeHTTP(w, r)
	return true
}
