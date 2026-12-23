package fakegitlab

import (
	"fmt"
	"maps"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

type talk struct {
	id    string
	notes []Object
}

var (
	calling   = regexp.MustCompile(`(?i)@(lumi-bot|team)`)
	notifying = regexp.MustCompile(`(?:@|&#64;|&commat;)[A-Za-z0-9_][A-Za-z0-9_.-]*`)
)

func now() string { return time.Now().UTC().Format("2006-01-02T15:04:05.000Z") }

func (p *Project) request(number int) Object {
	for _, m := range p.MergeRequests {
		if m["iid"] == number {
			return m
		}
	}
	panic(fmt.Sprintf("%s has no merge request !%d", p.path(), number))
}

func (g *GitLab) refresh(p *Project, m Object) {
	if g.git == nil || m["_frozen"] == true {
		return
	}
	if head := g.git.Head(p.path(), text(m, "source_branch")); head != "" {
		m["sha"] = head
		target := g.git.Head(p.path(), text(m, "target_branch"))
		m["diff_refs"] = Object{"base_sha": g.git.In(p.path(), "git merge-base "+target+" "+head+" || true"), "start_sha": target, "head_sha": head}
	}
}

func (g *GitLab) Freeze(p *Project, number int, frozen bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	m := p.request(number)
	g.refresh(p, m)
	m["_frozen"] = frozen
}

func (g *GitLab) SetPipeline(p *Project, number int, change Object, jobs ...Object) {
	g.mu.Lock()
	defer g.mu.Unlock()
	m := p.request(number)
	g.refresh(p, m)
	m["head_pipeline"] = p.pipeline(with(Object{"sha": m["sha"], "ref": fmt.Sprintf("refs/merge-requests/%d/head", number)}, change), jobs)
}

func (g *GitLab) SetBranchPipeline(p *Project, branch string, change Object, jobs ...Object) {
	g.mu.Lock()
	defer g.mu.Unlock()
	p.pipeline(with(Object{"ref": branch}, change), jobs)
}

func (p *Project) pipeline(change Object, jobs []Object) Object {
	i := slices.IndexFunc(p.Pipelines, func(o Object) bool { return o["id"] == change["id"] })
	if i < 0 {
		p.Pipelines = append(p.Pipelines, Pipeline(with(Object{"created_at": now()}, change)))
		i = len(p.Pipelines) - 1
	}
	maps.Copy(p.Pipelines[i], change)
	if p.Under == nil {
		p.Under = map[string][]Object{}
	}
	at := fmt.Sprintf("pipelines/%v/jobs", change["id"])
	if jobs != nil || p.Under[at] == nil {
		p.Under[at] = []Object{}
	}
	for _, job := range jobs {
		p.Under[at] = append(p.Under[at], Job(job))
		p.Jobs = append(p.Jobs, Job(job))
	}
	return p.Pipelines[i]
}

func (g *GitLab) SetCommit(p *Project, change Object) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if p.Commits == nil {
		p.Commits = map[string][]Object{}
	}
	p.Commits[text(change, "id")] = []Object{Commit(change)}
}

func (g *GitLab) SetLog(p *Project, job int, text string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if p.Logs == nil {
		p.Logs = map[int]string{}
	}
	p.Logs[job] = text
}

func (g *GitLab) AddUser(id int, username string, change Object) Object {
	g.mu.Lock()
	defer g.mu.Unlock()
	user := with(Person(id, username), change)
	g.users = append(g.users, user)
	return user
}

func (g *GitLab) SetMember(p *Project, user int, change Object) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if p.members == nil {
		p.members = map[int]Object{}
	}
	if change == nil {
		delete(p.members, user)
		return
	}
	i := slices.IndexFunc(g.users, func(u Object) bool { return u["id"] == user })
	p.members[user] = with(maps.Clone(g.users[i]), change)
}

func (g *GitLab) Say(p *Project, number, user int, discussion, body string, change Object) (string, int) {
	g.mu.Lock()
	defer g.mu.Unlock()
	i := slices.IndexFunc(g.users, func(u Object) bool { return u["id"] == user })
	note := with(Object{"author": Object{"id": user, "username": g.users[i]["username"]}}, change)
	id, made := g.say(p, number, discussion, body, note)
	if found := calling.FindString(body); found != "" {
		action := "mentioned"
		if strings.HasPrefix(body, "@") && !strings.EqualFold(found, "@team") {
			action = "directly_addressed"
		}
		g.todo(p, number, made["id"].(int), action)
	}
	return id, made["id"].(int)
}

func (g *GitLab) say(p *Project, number int, discussion, body string, change Object) (string, Object) {
	g.notes++
	made := with(Note(5000+g.notes, body), with(Object{"created_at": now(), "updated_at": now(), "noteable_iid": number, "project_id": p.id()}, change))
	if p.talks == nil {
		p.talks = map[int][]*talk{}
	}
	i := slices.IndexFunc(p.talks[number], func(t *talk) bool { return t.id == discussion })
	if i < 0 {
		p.talks[number] = append(p.talks[number], &talk{id: fmt.Sprintf("%040x", g.notes)})
		i = len(p.talks[number]) - 1
	}
	t := p.talks[number][i]
	t.notes = append(t.notes, made)
	g.commented(p, number)
	return t.id, made
}

func (g *GitLab) commented(p *Project, number int) {
	count := 0
	for _, t := range p.talks[number] {
		count += len(where(t.notes, func(n Object) bool { return n["system"] != true }))
	}
	m := p.request(number)
	m["user_notes_count"], m["updated_at"] = count, now()
}

func (g *GitLab) EditNote(p *Project, number, note int, change Object) {
	g.mu.Lock()
	defer g.mu.Unlock()
	for _, t := range p.talks[number] {
		t.notes = slices.DeleteFunc(t.notes, func(n Object) bool { return change == nil && n["id"] == note })
		for _, n := range t.notes {
			if n["id"] == note {
				n["updated_at"] = now()
				maps.Copy(n, change)
			}
		}
	}
	g.commented(p, number)
}

func (g *GitLab) Discussion(p *Project, number int, id string) []Object {
	g.mu.Lock()
	defer g.mu.Unlock()
	var out []Object
	for _, t := range p.talks[number] {
		if id == "" || t.id == id {
			for _, n := range t.notes {
				out = append(out, maps.Clone(n))
			}
		}
	}
	return out
}

func (g *GitLab) Notified() []string {
	g.mu.Lock()
	defer g.mu.Unlock()
	return slices.Clone(g.notified)
}

func (g *GitLab) todo(p *Project, number, note int, action string) {
	m := p.request(number)
	g.todos = append(g.todos, Object{
		"id": 900 + len(g.todos), "project": Object{"id": p.id(), "path_with_namespace": p.path()}, "author": Person(2, "reviewer"), "action_name": action,
		"target_type": "MergeRequest", "target": public(m), "target_url": fmt.Sprintf("%s#note_%d", m["web_url"], note), "body": "…", "state": "pending", "created_at": now(),
		"_of": p, "_number": number,
	})
}

func (g *GitLab) PendingTodos() int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return len(where(g.todos, func(t Object) bool { return t["state"] == "pending" }))
}

func (g *GitLab) described(in Object, name string) {
	said := text(in, name)
	g.commands = append(g.commands, quickAction.FindAllString(said, -1)...)
	g.notified = append(g.notified, notifying.FindAllString(said, -1)...)
	if said != "" {
		in[name] = strings.TrimRight(quickAction.ReplaceAllString(said, ""), " \n")
	}
}

func (g *GitLab) own(r *request) (in Object, change Object, ok bool) {
	in, ok = r.body()
	if !ok {
		return nil, nil, false
	}
	if g.role < 20 {
		refuse(r, 403, "403 Forbidden")
		return nil, nil, false
	}
	if strings.TrimSpace(text(in, "body")) == "" {
		refuse(r, 400, "400 Bad request - Note {:note=>[\"can't be blank\"]}")
		return nil, nil, false
	}
	if !slices.ContainsFunc(r.project.MergeRequests, func(m Object) bool { return m["iid"] == r.number("iid") }) {
		r.missing("Merge Request")
		return nil, nil, false
	}
	g.described(in, "body")
	for _, t := range g.todos {
		if t["_of"] == r.project && t["_number"] == r.number("iid") {
			t["state"] = "done"
		}
	}
	return in, Object{"author": Person(Bot, "lumi-bot")}, true
}

func (t *talk) object() Object {
	notes := []Object{}
	for _, n := range t.notes {
		notes = append(notes, public(n))
	}
	return Object{"id": t.id, "individual_note": len(t.notes) == 1, "notes": notes}
}

func (g *GitLab) following() {
	const inRequest = "projects/{project}/merge_requests/{iid}/"
	g.handle("GET", inRequest+"discussions", "", func(r *request) {
		rows := []Object{}
		for _, t := range r.project.talks[r.number("iid")] {
			if len(t.notes) > 0 {
				rows = append(rows, t.object())
			}
		}
		r.page(rows)
	})
	g.handle("POST", inRequest+"discussions/{discussion}/notes", "", func(r *request) {
		in, by, ok := g.own(r)
		if !ok {
			return
		}
		if !slices.ContainsFunc(r.project.talks[r.number("iid")], func(t *talk) bool { return t.id == r.req.PathValue("discussion") }) {
			r.missing("Discussion")
			return
		}
		_, made := g.say(r.project, r.number("iid"), r.req.PathValue("discussion"), text(in, "body"), by)
		r.WriteHeader(201)
		r.one(made)
	})
	g.handle("POST", inRequest+"notes", "", func(r *request) {
		if in, by, ok := g.own(r); ok {
			_, made := g.say(r.project, r.number("iid"), "", text(in, "body"), by)
			r.WriteHeader(201)
			r.one(made)
		}
	})
	g.handle("POST", inRequest+"discussions", "", func(r *request) {
		in, by, ok := g.own(r)
		if !ok {
			return
		}
		at, _ := in["position"].(Object)
		if at == nil || !r.project.shows(r.number("iid"), at) {
			refuse(r, 400, "400 Bad request - Note {:line_code=>[\"can't be blank\", \"must be a valid line code\"]}")
			return
		}
		by["position"], by["resolvable"], by["resolved"], by["type"] = at, true, false, "DiffNote"
		id, _ := g.say(r.project, r.number("iid"), "", text(in, "body"), by)
		r.WriteHeader(201)
		talks := r.project.talks[r.number("iid")]
		r.one(talks[slices.IndexFunc(talks, func(t *talk) bool { return t.id == id })].object())
	})
	g.handle("GET", "todos", "action type state", func(r *request) {
		r.page(r.order(where(g.todos, func(t Object) bool {
			return r.wants(t, "state") && (r.query.Get("action") == "" || r.query.Get("action") == text(t, "action_name")) && (r.query.Get("type") == "" || r.query.Get("type") == text(t, "target_type"))
		}), "id", "desc"))
	})
	g.handle("POST", "todos/{id}/mark_as_done", "", func(r *request) {
		for _, t := range g.todos {
			if t["id"] == r.number("id") {
				t["state"] = "done"
				r.WriteHeader(201)
				r.one(t)
				return
			}
		}
		refuse(r, 404, "404 Not found")
	})
	g.handle("GET", "users", "username", func(r *request) {
		r.page(where(g.users, func(u Object) bool { return strings.EqualFold(text(u, "username"), r.query.Get("username")) }))
	})
}

func (p *Project) shows(number int, at Object) bool {
	line := func(name string) int {
		n, _ := at[name].(float64)
		return int(n)
	}
	for _, d := range p.Under[fmt.Sprintf("merge_requests/%d/diffs", number)] {
		if d["new_path"] != at["new_path"] || d["old_path"] != at["old_path"] {
			continue
		}
		from, to := 0, 0
		for _, row := range strings.Split(text(d, "diff"), "\n") {
			if head := regexp.MustCompile(`^@@ -(\d+)(?:,\d+)? \+(\d+)`).FindStringSubmatch(row); head != nil {
				from, _ = strconv.Atoi(head[1])
				to, _ = strconv.Atoi(head[2])
				continue
			}
			old, fresh := 0, 0
			if !strings.HasPrefix(row, "+") {
				old, from = from, from+1
			}
			if !strings.HasPrefix(row, "-") {
				fresh, to = to, to+1
			}
			if old == line("old_line") && fresh == line("new_line") {
				return true
			}
		}
	}
	return false
}

func (g *GitLab) reviewers(p *Project, wanted any) []Object {
	out := []Object{}
	ids, _ := wanted.([]any)
	for _, id := range ids {
		n, _ := id.(float64)
		if m := p.members[int(n)]; m != nil {
			out = append(out, Object{"id": int(n), "username": m["username"], "name": m["name"], "state": "active"})
		}
	}
	return out
}
