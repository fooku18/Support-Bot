package baseline

import (
	"fmt"

	"lumi/e2e/fakeslack"
	"lumi/e2e/parity"
)

func (s *Stack) workspace() string { return "/api/installations/" + fakeslack.TeamID }

func (s *Stack) Trust(bot string) error {
	return s.call("PATCH", s.workspace(), map[string]any{"trustedBotSenders": []map[string]any{{"botId": bot, "allChannels": true}}}, nil)
}

func (s *Stack) CrossPost(on bool) error {
	return s.call("PUT", s.workspace()+"/cross-post", map[string]any{"crossPost": on}, nil)
}

func (s *Stack) Connect(kind, label string, given, credential any) error {
	body := map[string]any{"kind": kind, "label": label, "settings": given}
	if credential != nil {
		body["credential"] = credential
	}
	return s.call("POST", s.workspace()+"/tools", body, nil)
}

func (s *Stack) Replies(channel string, inThreads, toNewMessages bool) error {
	fp, err := s.fingerprint(channel)
	if err != nil {
		return err
	}
	return s.settled(s.call("PUT", s.channel(channel)+"/replies", map[string]any{"autoReplies": inThreads, "newThreads": toNewMessages, "fingerprint": fp}, nil))
}

const duePlans = `update native_agents.followups set due_at = now() where state = 'pending' and task_key like '%%%s%%'`

const dueSchedules = `const { DatabaseSync } = require('node:sqlite');
new DatabaseSync('` + storePath + `/admin.sqlite').exec("pragma busy_timeout = 5000; update channel_schedules set next_run_at = " + (Date.now() - 1000) + " where channel_id = '%s'")`

func (s *Stack) Due(channel string) error {
	s.docker("exec", s.id+"-native-postgres", "psql", "-U", "postgres", "-d", "native_answer", "-c", fmt.Sprintf(duePlans, channel))
	s.docker("exec", s.id+"-admin", "node", "-e", fmt.Sprintf(dueSchedules, channel))
	return nil
}

func (s *Stack) Deliver(path, body string) (int, error) { return parity.Deliver(s.admin+path, body) }
