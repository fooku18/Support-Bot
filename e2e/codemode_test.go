package e2e

import (
	"fmt"
	"net/url"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"lumi/e2e/fakemodel"
	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/e2e/world"
	"lumi/internal/codemode"
	"lumi/internal/spec"
)

func withCodeMode(t *testing.T, program string) *world.World {
	t.Helper()
	w := world.New(t)
	if _, err := rig.Connect(t.Context(), w.Settings, codemode.Integration(nil).Kind, "Scripts", nil, nil); err != nil {
		t.Fatal(err)
	}
	w.Model.SetScript(func(r fakemodel.Request) *fakemodel.Reply {
		text := r.AllText()
		_, result, ended := strings.Cut(text, `{"success":`)
		switch {
		case ended:
			return fakemodel.Text("the script says " + result)
		case r.HasTool("execute_typescript"):
			return fakemodel.Tool("execute_typescript", map[string]string{"code": program})
		}
		return fakemodel.Tool("search_tools", map[string]string{"query": "run a typescript program"})
	})
	return w
}

func TestTheModelAnswersWithAScript(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "JSM-7")
	w := withCodeMode(t, `
		interface Profile { name: string; isBot: boolean }
		const ids: string[] = ['U0E2EP0001', 'U0E2EP0002'];
		const people = await Promise.all(ids.map((user) => external_slack_get_user({ user })));
		return people.map(({ data }: { data: { user: Profile } }) => data.user.name).reverse();
	`)
	channel, user := w.Channel("alerts")
	w.Channel("elsewhere")
	w.Start()
	root := w.Say(channel, user, "", "who is here?")
	if text := w.Await(channel, root, 1)[0].Plain(); !strings.Contains(text, `the script says true,"result":["person elsewhere","person alerts"]}`) {
		t.Errorf("answer: %s", text)
	}
}

func TestARunWhoseScriptLostAccessPostsNothing(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "JSM-12")
	w := withCodeMode(t, `for (;;) await external_slack_get_user({ user: 'U0E2EP0001' }).catch(() => 0)`)
	channel, user := w.Channel("alerts")
	var once sync.Once
	w.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method == "users.info" && len(w.Model.Requests()) > 1 {
			once.Do(func() {
				if err := w.Settings.TurnOff(t.Context(), rig.Actor, fakeslack.TeamID, channel); err != nil {
					t.Error(err)
				}
			})
		}
		return nil
	})
	p := w.Start()
	root := w.Say(channel, user, "", "go")
	outcome := ""
	p.Until("the end of the run", func() bool {
		return w.DB.QueryRow(t.Context(), "select outcome from runs where source_ts = $1 and state = 'done'", root).Scan(&outcome) == nil
	})
	if got := fmt.Sprintf("%s %d %d", outcome, len(w.Answers(channel, root)), len(w.Model.Requests())); got != "canceled 0 2" {
		t.Errorf("outcome, answers and model requests: %s", got)
	}
}

func TestAScriptRunsAgainAfterARestart(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "JSM-23")
	w := withCodeMode(t, `
		const { data } = await external_slack_get_user({ user: 'U0E2EP0002' });
		const end = Date.now() + 5000;
		while (Date.now() < end) {}
		return data.user.name;
	`)
	channel, user := w.Channel("alerts")
	w.Channel("elsewhere")
	reads := func() int {
		return len(slices.DeleteFunc(w.Slack.Calls("users.info"), func(c fakeslack.Call) bool { return c.Params.Get("user") != "U0E2EP0002" }))
	}
	p := w.Start()
	root := w.Say(channel, user, "", "go")
	p.Until("the call of the script", func() bool { return len(w.Model.Requests()) > 1 })
	time.Sleep(200 * time.Millisecond)
	p.Stop()
	before := reads()
	p = w.Start()
	p.Until("the read of the script", func() bool { return reads() > before })
	p.Stop()
	asked := len(w.Model.Requests())
	if n := len(w.Answers(channel, root)); n > 0 || !strings.Contains(p.Log(), `"outcome":"Error"`) {
		t.Errorf("the server stopped with %d answers and did not end the script:\n%s", n, p.Log())
	}
	w.Start()
	if text := w.Await(channel, root, 1)[0].Plain(); !strings.Contains(text, `the script says true,"result":"person elsewhere"}`) {
		t.Errorf("answer: %s", text)
	}
	if n := len(w.Model.Requests()) - asked; n != 1 {
		t.Errorf("the model was asked %d times after the script had begun", n)
	}
}
