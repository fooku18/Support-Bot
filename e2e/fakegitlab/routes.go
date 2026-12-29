package fakegitlab

import (
	"encoding/base64"
	"fmt"
	"maps"
	"path"
	"slices"
	"strconv"
	"strings"
	"time"
)

const listFilters = "scope state search author_username assignee_username labels milestone created_after created_before updated_after updated_before order_by sort"

func (g *GitLab) routes() {
	const inProject = "projects/{project}/"
	g.handle("GET", "projects", "membership archived simple order_by sort search search_namespaces", func(r *request) { r.page(g.listProjects(r)) })
	g.handle("GET", "projects/{project}", "", func(r *request) { r.one(r.project.Data) })

	lists := map[string]struct {
		params string
		rows   func(p *Project) []Object
	}{
		"issues":         {listFilters, func(p *Project) []Object { return p.Issues }},
		"merge_requests": {listFilters + " reviewer_username source_branch target_branch wip merged_after merged_before", func(p *Project) []Object { return p.MergeRequests }},
	}
	for name, l := range lists {
		g.handle("GET", inProject+name, l.params, func(r *request) { r.page(filtered(r, l.rows(r.project))) })
		g.handle("GET", inProject+name+"/{iid}", "", func(r *request) {
			for _, one := range l.rows(r.project) {
				if name == "merge_requests" {
					g.refresh(r.project, one)
				}
			}
			r.pick(l.rows(r.project), "iid", r.number("iid"))
		})
		g.handle("GET", "groups/{group}/"+name, l.params, func(r *request) {
			var rows []Object
			for _, p := range g.projects {
				if !p.Hidden && strings.HasPrefix(p.path(), r.req.PathValue("group")+"/") {
					rows = append(rows, l.rows(p)...)
				}
			}
			if rows == nil {
				r.missing("Group")
				return
			}
			r.page(filtered(r, rows))
		})
		g.handle("GET", name, l.params, func(r *request) {
			var rows []Object
			for _, p := range g.projects {
				if !p.Hidden && r.query.Get("scope") == "all" {
					rows = append(rows, l.rows(p)...)
				}
			}
			r.page(filtered(r, rows))
		})
	}
	for _, under := range []string{"issues/{iid}/notes", "merge_requests/{iid}/notes", "merge_requests/{iid}/diffs", "merge_requests/{iid}/commits", "merge_requests/{iid}/pipelines", "pipelines/{iid}/jobs"} {
		params := ""
		if strings.HasSuffix(under, "notes") {
			params = "sort order_by"
		}
		if strings.HasSuffix(under, "jobs") {
			params = "scope[]"
		}
		g.handle("GET", inProject+under, params, func(r *request) {
			rows, ok := r.project.Under[strings.Replace(under, "{iid}", r.req.PathValue("iid"), 1)]
			if scope := r.query["scope[]"]; scope != nil {
				rows = where(rows, func(job Object) bool { return slices.Contains(scope, text(job, "status")) })
			}
			if !ok {
				refuse(r, 404, "404 Not found")
				return
			}
			r.page(rows)
		})
	}

	g.handle("GET", inProject+"pipelines", "ref status scope order_by sort", func(r *request) {
		rows := where(r.project.Pipelines, func(p Object) bool {
			ended := slices.Contains([]string{"success", "failed", "canceled", "skipped"}, text(p, "status"))
			return r.wants(p, "ref") && r.wants(p, "status") && (r.query.Get("scope") != "finished" || ended)
		})
		if r.query.Has("order_by") {
			rows = r.order(rows, "id", "desc")
		}
		r.page(rows)
	})
	g.handle("GET", inProject+"pipelines/{id}", "", func(r *request) { r.pick(r.project.Pipelines, "id", r.number("id")) })
	g.handle("GET", inProject+"jobs/{id}", "", func(r *request) { r.pick(r.project.Jobs, "id", r.number("id")) })
	g.handle("GET", inProject+"jobs/{id}/trace", "", func(r *request) {
		log, ok := r.project.Logs[r.number("id")]
		if !ok {
			refuse(r, 404, "404 Not found")
			return
		}
		r.Header().Set("Content-Type", "text/plain")
		r.Write([]byte(log))
	})
	g.handle("GET", inProject+"deployments", "environment updated_after updated_before order_by sort", func(r *request) {
		if r.query.Get("order_by") != "updated_at" && (r.query.Has("updated_after") || r.query.Has("updated_before")) {
			refuse(r, 400, "400 Bad request - `updated_at` filter and `updated_at` sorting must be paired")
			return
		}
		rows := where(r.project.Deployments, func(d Object) bool {
			env := r.query.Get("environment")
			return (env == "" || text(d["environment"].(Object), "name") == env) && r.within(d, "updated")
		})
		r.page(r.order(rows, "id", "asc"))
	})

	g.handle("GET", inProject+"repository/branches", "search", func(r *request) { r.page(named(r, r.project.Branches)) })
	g.handle("GET", inProject+"repository/tags", "search order_by sort", func(r *request) { r.page(named(r, r.project.Tags)) })
	g.handle("GET", inProject+"repository/commits", "ref_name path since until", func(r *request) {
		ref := r.query.Get("ref_name")
		if ref == "" {
			ref = r.project.branch()
		}
		r.page(where(r.project.Commits[ref], func(c Object) bool {
			touched, _ := c["_paths"].([]string)
			at := moment(c["committed_date"])
			return (!r.query.Has("path") || slices.Contains(touched, r.query.Get("path"))) &&
				(!r.query.Has("since") || !at.Before(moment(r.query.Get("since")))) && (!r.query.Has("until") || !at.After(moment(r.query.Get("until"))))
		}))
	})
	g.handle("GET", inProject+"repository/commits/{sha}", "", func(r *request) {
		for _, list := range r.project.Commits {
			for _, c := range list {
				if strings.HasPrefix(text(c, "id"), r.req.PathValue("sha")) {
					r.one(c)
					return
				}
			}
		}
		r.missing("Commit")
	})
	g.handle("GET", inProject+"repository/commits/{sha}/refs", "type", func(r *request) { g.refs(r) })
	g.handle("GET", inProject+"repository/tree", "ref path recursive", tree)
	g.handle("GET", inProject+"repository/files/{file}", "ref", file)
	g.handle("GET", inProject+"search", "scope search", func(r *request) { g.search(r, []*Project{r.project}) })
	g.handle("GET", "search", "scope search", func(r *request) {
		if scope := r.query.Get("scope"); scope == "blobs" || scope == "commits" {
			r.WriteHeader(400)
			fmt.Fprint(r, `{"error":"Scope supported only with advanced search or exact code search"}`)
			return
		}
		g.search(r, where(g.projects, func(p *Project) bool { return !p.Hidden }))
	})
}

func where[T any](all []T, keep func(T) bool) []T {
	return slices.DeleteFunc(slices.Clone(all), func(o T) bool { return !keep(o) })
}

func (r *request) pick(all []Object, key string, value int) {
	for _, o := range all {
		if o[key] == value {
			r.one(o)
			return
		}
	}
	refuse(r, 404, "404 Not found")
}

func (r *request) wants(o Object, name string) bool {
	return !r.query.Has(name) || text(o, name) == r.query.Get(name)
}

func moment(v any) time.Time {
	s, _ := v.(string)
	at, _ := time.Parse(time.RFC3339, s)
	return at
}

func (r *request) within(o Object, what string) bool {
	at := moment(o[what+"_at"])
	from, to := r.query.Get(what+"_after"), r.query.Get(what+"_before")
	return (from == "" && to == "" || !at.IsZero()) && (from == "" || !at.Before(moment(from))) && (to == "" || !at.After(moment(to)))
}

func (r *request) order(rows []Object, by, direction string) []Object {
	if v := r.query.Get("order_by"); v != "" {
		by = v
	}
	if v := r.query.Get("sort"); v != "" {
		direction = v
	}
	rows = slices.Clone(rows)
	slices.SortStableFunc(rows, func(a, b Object) int {
		if direction == "desc" {
			a, b = b, a
		}
		return strings.Compare(fmt.Sprint(a[by]), fmt.Sprint(b[by]))
	})
	return rows
}

func filtered(r *request, rows []Object) []Object {
	person := func(o Object, one, many, param string) bool {
		name := r.query.Get(param)
		if name == "" {
			return true
		}
		who, _ := o[one].(Object)
		if text(who, "username") == name {
			return true
		}
		list, _ := o[many].([]Object)
		return slices.ContainsFunc(list, func(p Object) bool { return text(p, "username") == name })
	}
	return r.order(where(rows, func(o Object) bool {
		state, words := r.query.Get("state"), r.query.Get("search")
		if state != "" && state != "all" && text(o, "state") != state {
			return false
		}
		if words != "" && !strings.Contains(strings.ToLower(text(o, "title")+" "+text(o, "description")), strings.ToLower(words)) {
			return false
		}
		if wanted := r.query.Get("labels"); wanted != "" {
			has, _ := o["labels"].([]string)
			for _, label := range strings.Split(wanted, ",") {
				if !slices.Contains(has, label) {
					return false
				}
			}
		}
		if title := r.query.Get("milestone"); title != "" {
			m, _ := o["milestone"].(Object)
			if text(m, "title") != title && (title != "Any" || m == nil) && (title != "None" || m != nil) {
				return false
			}
		}
		if wip := r.query.Get("wip"); wip != "" && o["draft"] != (wip == "yes") {
			return false
		}
		return person(o, "author", "", "author_username") && person(o, "", "assignees", "assignee_username") && person(o, "", "reviewers", "reviewer_username") &&
			r.wants(o, "source_branch") && r.wants(o, "target_branch") && r.within(o, "created") && r.within(o, "updated") && r.within(o, "merged")
	}), "created_at", "desc")
}

func (g *GitLab) listProjects(r *request) []Object {
	var rows []Object
	words := strings.ToLower(r.query.Get("search"))
	for _, p := range g.projects {
		if p.Hidden || p.NotMember && r.query.Get("membership") == "true" || r.query.Get("archived") == "false" && p.Data["archived"] == true {
			continue
		}
		in := p.path()
		if r.query.Get("search_namespaces") != "true" {
			in = path.Base(in)
		}
		if !strings.Contains(strings.ToLower(in), words) {
			continue
		}
		row := maps.Clone(p.Data)
		if r.query.Get("simple") == "true" {
			delete(row, "visibility")
			delete(row, "archived")
		}
		rows = append(rows, row)
	}
	return r.order(rows, "created_at", "desc")
}

func named(r *request, rows []Object) []Object {
	words := r.query.Get("search")
	return where(rows, func(o Object) bool {
		name := text(o, "name")
		if start, ok := strings.CutPrefix(words, "^"); ok {
			return strings.HasPrefix(name, start)
		}
		if end, ok := strings.CutSuffix(words, "$"); ok {
			return strings.HasSuffix(name, end)
		}
		return strings.Contains(name, words)
	})
}

func file(r *request) {
	files, ok := r.project.Files[r.query.Get("ref")]
	if !ok {
		r.missing("Commit")
		return
	}
	name := r.req.PathValue("file")
	content, ok := files[name]
	if !ok {
		r.missing("File")
		return
	}
	r.one(Object{
		"file_name": path.Base(name), "file_path": name, "size": len(content), "encoding": "base64", "content": base64.StdEncoding.EncodeToString([]byte(content)),
		"content_sha256": "4c294617b60715c1d218e61164a3abd4808a4284cbc30e6728a01ad9aada4481", "ref": r.query.Get("ref"), "blob_id": "79f7bbd25901e8334750839545a9bd021f0e4c83",
		"commit_id": "d5a3ff139356ce33e37e73add446f16869741b50", "last_commit_id": "570e7b2abdd848b95f2f578043fc23bd6f6fd24d", "execute_filemode": false,
	})
}

func tree(r *request) {
	files, ok := r.project.Files[r.query.Get("ref")]
	under := r.query.Get("path")
	if under != "" {
		under += "/"
	}
	seen := map[string]Object{}
	for name := range files {
		rest, in := strings.CutPrefix(name, under)
		if !in {
			continue
		}
		parts := strings.Split(rest, "/")
		for i := range parts {
			at := under + strings.Join(parts[:i+1], "/")
			if i == len(parts)-1 {
				seen[at] = Object{"id": "79f7bbd25901e8334750839545a9bd021f0e4c83", "name": parts[i], "type": "blob", "path": at, "mode": "100644"}
			} else if i == 0 || r.query.Get("recursive") == "true" {
				seen[at] = Object{"id": "5937ac0a7beb003549fc5fd26fc247adbce4a52e", "name": parts[i], "type": "tree", "path": at, "mode": "040000"}
			}
			if r.query.Get("recursive") != "true" {
				break
			}
		}
	}
	if !ok || len(seen) == 0 {
		r.missing("Tree")
		return
	}
	var rows []Object
	for _, name := range slices.Sorted(maps.Keys(seen)) {
		rows = append(rows, seen[name])
	}
	r.page(rows)
}

func (g *GitLab) search(r *request, in []*Project) {
	words := strings.ToLower(r.query.Get("search"))
	has := func(o Object, fields ...string) bool {
		return slices.ContainsFunc(fields, func(f string) bool { return strings.Contains(strings.ToLower(text(o, f)), words) })
	}
	rows := []Object{}
	for _, p := range in {
		switch r.query.Get("scope") {
		case "issues":
			rows = append(rows, where(p.Issues, func(o Object) bool { return has(o, "title", "description") })...)
		case "merge_requests":
			rows = append(rows, where(p.MergeRequests, func(o Object) bool { return has(o, "title", "description") })...)
		case "commits":
			for _, c := range where(p.Commits[p.branch()], func(o Object) bool { return has(o, "message") }) {
				rows = append(rows, with(maps.Clone(c), Object{"project_id": p.id()}))
			}
		case "blobs":
			files := p.Files[p.branch()]
			for _, name := range slices.Sorted(maps.Keys(files)) {
				before, _, found := strings.Cut(strings.ToLower(files[name]), words)
				if !found {
					continue
				}
				line := strings.Count(before, "\n")
				data := strings.Join(strings.SplitAfter(files[name], "\n")[line:], "")
				rows = append(rows, Object{"basename": strings.TrimSuffix(name, path.Ext(name)), "data": data, "path": name, "filename": name, "id": nil, "ref": p.branch(), "startline": line + 1, "project_id": p.id()})
			}
		default:
			r.WriteHeader(400)
			fmt.Fprint(r, `{"error":"scope does not have a valid value"}`)
			return
		}
	}
	r.page(rows)
}

func SHA(n int) string { return strings.Repeat(strconv.Itoa(n%10), 40) }
