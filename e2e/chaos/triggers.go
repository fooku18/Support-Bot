package chaos

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"time"

	"lumi/e2e/fakeslack"
	"lumi/internal/settings"
)

func (s *Storm) trigger(ctx context.Context, channel, user, kind, instructions string) settings.Trigger {
	name, cron, zone := kind, "0 9 * * *", "UTC"
	one, err := s.w.Settings.AddTrigger(ctx, settings.SlackMember(fakeslack.TeamID, user), fakeslack.TeamID, channel, kind, settings.TriggerEdit{Name: &name, Instructions: &instructions, Cron: &cron, Zone: &zone})
	if err != nil {
		s.w.T.Fatal(err)
	}
	return one
}

func (s *Storm) hook(ctx context.Context, one settings.Trigger) {
	roll := s.dice.Roll("hook " + one.Name)
	for n := 1; n <= 25 && ctx.Err() == nil; n++ {
		key := fmt.Sprintf("hook-%s-%d.", one.ID, n)
		s.ledger.note("hooks", "deliver %s", key)
		took := s.await(ctx, time.Minute, func() bool {
			status := s.deliver(one, key)
			if status != http.StatusAccepted {
				time.Sleep(200 * time.Millisecond)
			}
			return status == http.StatusAccepted
		})
		if took {
			s.ledger.mu.Lock()
			s.ledger.hooks[key] = one.ID
			s.ledger.mu.Unlock()
			s.ledger.note("hooks", "taken %s", key)
		}
		if roll.IntN(3) == 0 {
			s.deliver(one, key)
		}
		s.await(ctx, time.Duration(500+roll.IntN(3000))*time.Millisecond, func() bool { return false })
	}
}

func (s *Storm) deliver(one settings.Trigger, key string) int {
	p := s.process()
	if p == nil || p.Address() == "" {
		return 0
	}
	r, _ := http.NewRequest(http.MethodPost, p.URL(one.Path()), strings.NewReader("STUB_REPLY "+key))
	r.Header.Set("X-Forwarded-Proto", "https")
	r.Header.Set("Idempotency-Key", key)
	client := http.Client{Timeout: 10 * time.Second}
	res, err := client.Do(r)
	if err != nil {
		return 0
	}
	res.Body.Close()
	return res.StatusCode
}

func (s *Storm) clock(ctx context.Context, one settings.Trigger) {
	roll := s.dice.Roll("clock " + one.Name)
	for ctx.Err() == nil {
		s.await(ctx, time.Duration(1000+roll.IntN(4000))*time.Millisecond, func() bool { return false })
		tag, err := s.w.DB.Exec(ctx, "update triggers set next_run = date_trunc('second', now()) where id = $1 and next_run > now()", one.ID)
		if err != nil || tag.RowsAffected() == 0 {
			continue
		}
		s.ledger.mu.Lock()
		s.ledger.planned[one.ID]++
		s.ledger.mu.Unlock()
		s.ledger.note("clock", "%s is due", one.ID)
	}
}

func (s *Storm) hurry(ctx context.Context) {
	for ctx.Err() == nil {
		s.w.DB.Exec(ctx, "update followups set due_at = date_trunc('second', now()) where due_at > now() and created_at < now() - interval '3 seconds'")
		s.await(ctx, time.Second, func() bool { return false })
	}
}
