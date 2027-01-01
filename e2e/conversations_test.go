//go:build linux

package e2e

import (
	"sync/atomic"
	"testing"
	"time"

	"lumi/e2e/boxes"
	"lumi/e2e/conversations"
	"lumi/e2e/fakegit"
	"lumi/e2e/fakegitlab"
	"lumi/e2e/fakeslack"
	"lumi/e2e/patience"
	"lumi/e2e/program"
	"lumi/e2e/rig"
	"lumi/e2e/world"
	"lumi/internal/integrations/gitlabtool"
	"lumi/internal/settings"
)

const schedulerLooksAfter = time.Minute

func TestConversations(t *testing.T) {
	t.Parallel()
	w := world.New(t)
	w.Env["ADMIN_PUBLIC_URL"], w.Env["MODEL_CATALOG"], w.Env["REANSWER_LADDER"] = conversations.Public, conversations.Catalog, conversations.Ladder
	w.Env["SANDBOX_IMAGE"], w.Env["SANDBOX_NETWORK"], w.Env["DOCKER_HOST"], w.Env["TMPDIR"] = "sandbox", boxes.Network, boxes.Of(t, program.Build(t)).Docker(), t.TempDir()
	w.Model.Judge(conversations.Judge)
	if _, err := w.Settings.SaveTrustedBots(t.Context(), rig.Actor, "T0E2E00001", []settings.TrustedBot{{BotID: conversations.Alerts, Everywhere: true}}); err != nil {
		t.Fatal(err)
	}
	if _, err := w.Settings.SetCrossPost(t.Context(), rig.Actor, "T0E2E00001", true); err != nil {
		t.Fatal(err)
	}
	for _, one := range []struct {
		slug, label string
		forMembers  bool
	}{{"surveys", "Customer surveys", true}, {"orders", "Order <archive>", false}, {"handbook", "Handbook", false}} {
		if _, err := rig.WorkingServer(t.Context(), w.Settings, one.slug, one.label, one.forMembers); err != nil {
			t.Fatal(err)
		}
	}
	none := func(sql string) func(string) bool {
		return func(channel string) bool {
			var open bool
			return w.DB.QueryRow(t.Context(), sql, channel).Scan(&open) == nil && !open
		}
	}
	git, gitlab := fakegit.New(t), fakegitlab.New()
	gitlab.Host(git)
	git.Project("group/app", map[string]string{"price.txt": "1.5\n"})
	gitlab.Add(&fakegitlab.Project{Data: fakegitlab.Object{"path_with_namespace": "group/app"}})
	w.Proxy.Handle(fakegitlab.Host, gitlab.Handler())
	forge, err := rig.Connect(t.Context(), w.Settings, gitlabtool.Kind, "GitLab", map[string]any{"host": fakegitlab.Host}, settings.Credential{"token": fakegit.Password})
	if err != nil {
		t.Fatal(err)
	}
	connect := func(channel, id string) error {
		_, err := w.Settings.Assign(t.Context(), rig.Actor, fakeslack.TeamID, channel, map[string]string{gitlabtool.Kind.Name: id})
		return err
	}
	var dues atomic.Int64
	stage := &conversations.Stage{
		Slack: w.Slack, Model: w.Model, Admin: world.Admin{World: w},
		TurnOn: func(channel, name string) error {
			if err := rig.TurnOn(t.Context(), w.Settings, channel, name); err != nil {
				return err
			}
			return connect(channel, "")
		},
		Code:    func(channel string) error { return connect(channel, forge.ID) },
		Handled: none("select exists (select 1 from slack_events where handled_at is null and lane like '%:' || $1 || ':%')"),
		Idle:    none("select exists (select 1 from runs where channel_id = $1 and state not in ('waiting', 'done'))"),
		Held:    none("select not exists (select 1 from runs where channel_id = $1 and state = 'working') or exists (select 1 from runs where channel_id = $1 and state = 'answered')"),
		Ignored: func(channel, bot string) bool {
			var there bool
			return w.DB.QueryRow(t.Context(), "select exists (select 1 from ignored_bots where channel_id = $1 and bot_id = $2)", channel, bot).Scan(&there) == nil && there
		},
		Due: func(channel string) error {
			inASecondOfItsOwn := time.Now().Add(time.Duration(dues.Add(1))*time.Second - time.Minute)
			if _, err := w.DB.Exec(t.Context(), "update followups f set due_at = $2 from runs r where r.id = f.run_id and r.channel_id = $1", channel, inASecondOfItsOwn); err != nil {
				return err
			}
			_, err := w.DB.Exec(t.Context(), "update triggers set next_run = $2 where channel_id = $1 and next_run is not null", channel, inASecondOfItsOwn)
			return err
		},
		Ago: func(channel string) error {
			_, err := w.DB.Exec(t.Context(), `with r as (update runs set created_at = created_at - interval '61 minutes' where channel_id = $1)
				update alerts set created_at = created_at - interval '61 minutes', since = since - interval '61 minutes' where channel_id = $1`, channel)
			return err
		},
		Publish: func(channel string) error {
			return rig.Publish(t.Context(), w.DB, channel)
		},
		Silence: 500 * time.Millisecond, Patience: patience.For(40*time.Second) + schedulerLooksAfter,
	}
	if err := w.Settings.TurnOnDirect(t.Context(), rig.Actor, fakeslack.TeamID); err != nil {
		t.Fatal(err)
	}
	w.Slack.SetFault(stage.Fault)
	p := w.Start()
	stage.Deliver = func(path, body string) (int, error) { return conversations.Deliver(p.URL(path), body) }
	t.Run("as recorded", func(t *testing.T) {
		for _, name := range conversations.Names() {
			t.Run(name, func(t *testing.T) {
				t.Parallel()
				if diff := conversations.Differs(conversations.Record(t, name), stage.Perform(t, name)); diff != "" {
					t.Errorf("not as recorded; AGENTS.md says how to record a change you meant to make (- recorded, + now):\n%s", diff)
				}
			})
		}
	})
}
