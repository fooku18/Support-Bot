package chaos

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"time"

	"lumi/e2e/boxes"
	"lumi/e2e/fakegit"
	"lumi/e2e/fakegitlab"
	"lumi/e2e/fakemodel"
	"lumi/e2e/rig"
	"lumi/internal/integrations/gitlabtool"
	"lumi/internal/settings"
)

const (
	mostApps  = 12
	mostTries = 6
	reviewer  = 2
	seeing    = 90 * time.Second
	wish      = "cents, please, in "
	published = "Prices show cents now, see !"
)

type workshop struct {
	*Storm
	*life
	git    *fakegit.Server
	gitlab *fakegitlab.GitLab
	apps   []change
}

type change struct {
	project *fakegitlab.Project
	path    string
	thread  string
	comment string
	late    bool
}

func init() { openWorkshop = openShop }

func openShop(ctx context.Context, s *Storm) coder {
	t := s.w.T
	w := &workshop{Storm: s, git: fakegit.New(t), gitlab: fakegitlab.New()}
	w.gitlab.Host(w.git)
	w.gitlab.AddUser(reviewer, "reviewer", nil)
	for n := range mostApps {
		path := fmt.Sprintf("group/app-%d", n)
		w.git.Project(path, map[string]string{"price.txt": "1.5\n"})
		w.apps = append(w.apps, change{path: path, project: w.gitlab.Add(&fakegitlab.Project{Data: fakegitlab.Object{"id": 100 + n, "path_with_namespace": path}})})
		w.gitlab.SetMember(w.apps[n].project, reviewer, fakegitlab.Object{"access_level": 30})
	}
	s.w.Proxy.Handle(fakegitlab.Host, w.gitlab.Handler())
	if _, err := rig.Connect(ctx, s.w.Settings, gitlabtool.Kind, "GitLab", map[string]any{"host": fakegitlab.Host}, settings.Credential{"token": fakegit.Password}); err != nil {
		t.Fatal(err)
	}
	sandboxes := boxes.New(t)
	s.w.Env["SANDBOX_IMAGE"], s.w.Env["SANDBOX_NETWORK"], s.w.Env["DOCKER_HOST"] = "sandbox", boxes.Network, sandboxes.Docker()
	sandboxes.Dies = func() bool { return w.loses("docker", false) }
	w.git.SetLost(func(pushed bool) bool { return w.loses("push", pushed) })
	w.gitlab.SetLost(func(c fakegitlab.Call, done bool) bool { return w.loses(c.Method, done) })
	return w
}

func (w *workshop) loses(what string, done bool) bool {
	if hit, _ := w.strikes("gitlab", fmt.Sprint(what, " ", done)); hit {
		return true
	}
	return w.rough.Load() > 0 && w.dice.Roll(fmt.Sprint("gitlab ", what, done)).IntN(1000) < breeze
}

func (w *workshop) model(r fakemodel.Request) *fakemodel.Reply {
	_, path, found := strings.Cut(r.AllText(), wish)
	if !found {
		return nil
	}
	path, _, _ = strings.Cut(path, " ")
	_, name, _ := strings.Cut(path, "/")
	last := string(r.Messages[len(r.Messages)-1].Content)
	w.ledger.note(path, "the model reads %.600s", last)
	type object = map[string]any
	for _, m := range slices.Backward(r.Messages) {
		said := string(m.Content)
		switch has := func(words string) bool { return m.Role == "user" && strings.Contains(said, words) }; {
		case has("asks you to change the merge request") && r.HasTool("write_file"):
			return fakemodel.Tool("write_file", object{"path": name + "/price.txt", "content": "1.50 each\n"})
		case has("Published " + path):
			_, link, _ := strings.Cut(said, "merge request !")
			number, _, _ := strings.Cut(link, " ")
			return fakemodel.Text("**" + published + number + ".**\n**Works:** the price reads 1.50.\n**Not tested:** nothing.")
		case has("The check failed") && r.HasTool("write_file"):
			return fakemodel.Tool("write_file", object{"path": name + "/price.txt", "content": "1.50\n"})
		case has("The check succeeded"):
			return fakemodel.Tool("publish", object{"title": "Show cents", "description": "Prices show cents."})
		case has("Wrote "), has("The plan is in force"):
			return fakemodel.Tool("verify", object{"command": "grep -F 1.50 price.txt"})
		case has("cloned " + path):
			return fakemodel.Tool("propose_plan", object{"plan": object{
				"goal": "Prices show cents.", "acceptance": object{"case": "The price reads 1.50", "fixture": "price.txt", "expected": "two decimals"},
				"changes": []object{{"file": name + "/price.txt", "what": "The price has cents", "symbols": []object{}, "noSymbolsBecause": "it is a plain text file"}},
				"checks":  []object{{"cwd": name, "command": "grep -F 1.50 price.txt"}}, "assumptions": []string{},
			}})
		case has(wish):
			return fakemodel.Tool("clone_repository", object{"project": path})
		}
	}
	return fakemodel.Text("I could not go on.")
}

func quoted(n int) string { return []string{"", "see\n> "}[n%2] }

func (w *workshop) live(ctx, storm context.Context, l *life) {
	w.life = l
	for n := range w.apps {
		if storm.Err() != nil {
			return
		}
		one := &w.apps[n]
		w.threads++
		w.thread = ""
		w.thread = w.mention(w.people[0], quoted(n)+wish+one.path+" and nothing else, "+w.token())
		one.thread = w.thread
		w.see(ctx, storm, one)
	}
}

func (w *workshop) see(ctx, storm context.Context, one *change) {
	tries, end := 0, time.Time{}
	for ctx.Err() == nil {
		if storm.Err() != nil && end.IsZero() {
			end, tries = time.Now().Add(seeing), 0
			one.late = true
		}
		if one.late {
			w.revive()
		}
		if !end.IsZero() && time.Now().After(end) || tries > mostTries {
			return
		}
		var state, outcome, answer string
		w.w.DB.QueryRow(ctx, "select state, outcome, answer from runs where channel_id = $1 and thread_ts = $2 order by created_at desc limit 1", w.channel, w.thread).Scan(&state, &outcome, &answer)
		button := ""
		switch {
		case strings.Contains(answer, published):
			if w.Comments {
				one.comment, _ = w.gitlab.Say(one.project, 1, reviewer, "", "@lumi-bot say each: "+wish+one.path+" too", nil)
				w.ledger.note(one.path, "a comment asks for a change")
			}
			return
		case state == "waiting":
			button = "Allow changes"
		case state == "done":
			button = "Try again"
		}
		if button != "" && w.push(button) {
			tries++
		}
		w.await(ctx, 700*time.Millisecond, func() bool { return false })
	}
}

func (w *workshop) push(text string) bool {
	for _, m := range slices.Backward(w.w.Slack.Thread(w.channel, w.thread)) {
		for _, b := range m.Buttons() {
			if m.FromApp() && !m.Deleted && b.Text == text {
				w.click(w.people[0], m.TS, b)
				return true
			}
		}
	}
	return false
}

func (w *workshop) unread() int { return w.gitlab.PendingTodos() }

func (w *workshop) replied(v *verdict, one change, commits []string) []string {
	replies := w.gitlab.Discussion(one.project, 1, one.comment)[1:]
	if len(replies) != 1 {
		v.wrong(one.path, "the comment on %s has %d replies: %v", one.path, len(replies), replies)
		return commits
	}
	said := replies[0]["body"].(string)
	w.ledger.note(one.path, "the comment on %s, which has the commits %v, reads %s", one.path, commits, said)
	named, pushed := strings.Contains(said, commits[0]), strings.Contains(said, "Pushed ")
	if len(commits) == 1 && pushed || len(commits) > 1 && !named && !strings.Contains(said, "unconfirmed") {
		v.wrong(one.path, "%s has the commits %v, but its comment reads %s", one.path, commits, said)
	}
	return commits[min(1, len(commits)-1):]
}

func (w *workshop) judge(v *verdict) {
	for _, one := range w.apps {
		if one.thread == "" {
			continue
		}
		requests := w.gitlab.Requests(one.project)
		branches := strings.Fields(w.git.In(one.path, "git for-each-ref --format='%(refname:short)'"))
		commits := strings.Fields(w.git.In(one.path, "git rev-list --all --not main"))
		if one.comment != "" && len(commits) > 0 {
			commits = w.replied(v, one, commits)
		}
		says := slices.ContainsFunc(v.posts, func(p post) bool {
			return p.ThreadTS == one.thread && p.event == "lumi_answer" && strings.Contains(p.Plain(), published)
		})
		w.ledger.note(one.path, "%s has %d merge requests, branches %v and %d commits; the answer says so: %v", one.path, len(requests), branches, len(commits), says)
		if len(requests) > 1 || len(branches) > 2 || len(commits) > 1 {
			v.wrong(one.path, "%s has %d merge requests, branches %v and %d commits", one.path, len(requests), branches, len(commits))
		}
		if says && len(requests)*len(commits) != 1 {
			v.wrong(one.path, "the answer names a merge request of %s, which has %d and %d commits", one.path, len(requests), len(commits))
		}
		if one.late && !says {
			v.wrong(one.path, "%s has no merge request, although nothing was in the way any more", one.path)
		}
	}
}
