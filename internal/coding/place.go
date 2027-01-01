package coding

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"lumi/internal/coding/box"
	"lumi/internal/db"
	"lumi/internal/sandbox"
	"lumi/internal/tool"
)

type place struct {
	life     chan struct{}
	reached  atomic.Pointer[sandbox.Client]
	admitted string
	secrets  secrets
	mu       sync.Mutex
	refused  struct {
		run   string
		count int
	}
}

type sandboxRow struct {
	Conversation string    `db:"conversation_id"`
	Name         string    `db:"name"`
	Cache        *string   `db:"cache"`
	MadeAt       time.Time `db:"made_at"`
	UsedAt       time.Time `db:"used_at"`
	SavedAt      time.Time `db:"saved_at"`
	Command      string    `db:"command"`
	Lost         string    `db:"lost"`
}

type checkout struct {
	Name      string `db:"name"`
	Project   string `db:"project"`
	ProjectID string `db:"project_id"`
	URL       string `db:"url"`
	Branch    string `db:"branch"`
	Base      string `db:"base"`
	Placed    string `db:"placed"`
	Changes   string `db:"changes"`
	Tree      string `db:"tree"`
	Problem   string `db:"problem"`
}

type session struct {
	*Service
	*place
	client    *sandbox.Client
	row       sandboxRow
	checkouts []checkout
}

const (
	starting        = "Starting the sandbox…"
	otherVersion    = "its image speaks version %d and this server version %d; deploy both from the same tag"
	sandboxColumns  = "conversation_id, name, cache, coalesce(made_at, 'epoch') as made_at, used_at, saved_at, command, lost"
	checkoutColumns = "name, project, project_id, url, branch, base, placed, changes, tree, problem"
)

func (s *Service) place(conversation string) *place {
	s.mu.Lock()
	defer s.mu.Unlock()
	p := s.places[conversation]
	if p == nil {
		p = &place{life: make(chan struct{}, 1)}
		s.places[conversation] = p
	}
	return p
}

func (p *place) lock(ctx context.Context) error {
	select {
	case p.life <- struct{}{}:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (p *place) tryLock() bool {
	select {
	case p.life <- struct{}{}:
		return true
	default:
		return false
	}
}

func (p *place) unlock() { <-p.life }

func (s *Service) load(ctx context.Context, conversation string) (*session, error) {
	row, err := db.One[sandboxRow](ctx, s.DB, "select "+sandboxColumns+" from sandboxes where conversation_id = $1", conversation)
	if err != nil {
		return nil, err
	}
	one := &session{Service: s, place: s.place(conversation), row: row}
	one.client = one.reached.Load()
	one.checkouts, err = db.All[checkout](ctx, s.DB, "select "+checkoutColumns+" from checkouts where conversation_id = $1 order by name", conversation)
	return one, err
}

func (one *session) reach(c *sandbox.Client) {
	one.client = c
	one.reached.Store(c)
}

func (one *session) lost(err error) error {
	if _, unreachable := errors.AsType[*sandbox.Lost](err); unreachable {
		one.reached.CompareAndSwap(one.client, nil)
	}
	return err
}

func (s *Service) open(ctx context.Context, r tool.Request, project string) (*session, error) {
	p := s.place(r.Conversation)
	if err := p.lock(ctx); err != nil {
		return nil, err
	}
	defer p.unlock()
	if _, err := s.DB.Exec(ctx, "insert into sandboxes (conversation_id, used_at, saved_at) values ($1, $2, $2) on conflict do nothing", r.Conversation, s.Now()); err != nil {
		return nil, err
	}
	one, err := s.load(ctx, r.Conversation)
	if err != nil {
		return nil, err
	}
	if _, err := s.DB.Exec(ctx, "update sandboxes set used_at = $2 where conversation_id = $1", r.Conversation, s.Now()); err != nil {
		return nil, err
	}
	if len(one.checkouts) == 0 && project == "" {
		return nil, errors.New("no repository is cloned in this thread yet; clone one with clone_repository first")
	}
	if err := one.admit(ctx, r); err != nil {
		return nil, err
	}
	if err := one.ready(ctx, r, project); err != nil {
		return nil, err
	}
	return one, one.bring(ctx, r)
}

func caller(r tool.Request) Caller { return Caller{Team: r.Team, Channel: r.Channel, Run: r.Run} }

func (one *session) admit(ctx context.Context, r tool.Request) error {
	if one.admitted == r.Run {
		return nil
	}
	held, err := db.All[struct {
		ProjectID string `db:"project_id"`
		Project   string `db:"project"`
	}](ctx, one.DB, "select project_id, project from checkouts where conversation_id = $1 union select project_id, project from git_dependencies where conversation_id = $1", r.Conversation)
	if err != nil {
		return err
	}
	for _, h := range held {
		now, err := one.Publisher.Find(ctx, caller(r), h.ProjectID)
		if errors.Is(err, ErrUnreadable) || err == nil && now.ID != h.ProjectID {
			return fmt.Errorf("the sandbox of this thread is closed: it holds %s, which this channel can no longer read. Tell the user that the work needs a channel with access to it, or a new thread", h.Project)
		}
		if err != nil {
			return fmt.Errorf("whether this channel may still read %s is not known: %w", h.Project, err)
		}
		if now.Project != h.Project {
			if err := one.moved(ctx, now); err != nil {
				return err
			}
		}
	}
	one.admitted = r.Run
	return nil
}

func (one *session) moved(ctx context.Context, now Repository) error {
	for _, table := range []string{"checkouts", "git_dependencies"} {
		if _, err := one.DB.Exec(ctx, "update "+table+" set project = $3, url = $4 where conversation_id = $1 and project_id = $2", one.row.Conversation, now.ID, now.Project, now.URL); err != nil {
			return err
		}
	}
	for i, c := range one.checkouts {
		if c.ProjectID == now.ID {
			one.checkouts[i].Project, one.checkouts[i].URL = now.Project, now.URL
		}
	}
	return nil
}

func (one *session) ready(ctx context.Context, r tool.Request, project string) error {
	if one.row.Name != "" && one.client != nil {
		found, err := one.Runtime.Look(ctx, one.row.Name)
		if err != nil {
			return fmt.Errorf("the state of the sandbox is not known: %w", err)
		}
		if found.State == box.Running && found.Address == one.client.Base {
			return nil
		}
		one.reach(nil)
	}
	if one.row.Name != "" {
		reason, err := one.await(ctx, r.Run)
		if err != nil {
			return err
		}
		if reason == "" {
			return nil
		}
		if err := one.gone(ctx, reason); err != nil {
			return err
		}
	}
	if err := one.make(ctx, r, project); err != nil {
		return err
	}
	reason, err := one.await(ctx, r.Run)
	if err != nil || reason == "" {
		return err
	}
	if err := errors.Join(one.gone(ctx, reason), one.leaveCache(ctx, one.DB)); err != nil {
		return err
	}
	return fmt.Errorf("the sandbox did not start: %s", reason)
}

func (one *session) await(ctx context.Context, run string) (gone string, err error) {
	until := one.row.MadeAt.Add(longestBoot)
	if soon := one.Now().Add(reconnect); soon.After(until) {
		until = soon
	}
	back := func() {}
	client, gone, err := one.boot(ctx, one.row.Name, until, func() { back = one.Board.Meanwhile(run, starting) })
	back()
	if client != nil {
		one.reach(client)
	}
	return gone, err
}

func (c Config) boot(ctx context.Context, name string, until time.Time, slow func()) (client *sandbox.Client, gone string, err error) {
	first := &sandbox.Client{Key: c.Key(name), HTTP: c.HTTP, Patience: time.Second}
	noticed := c.Now().Add(slowBoot)
	for wait := 50 * time.Millisecond; ; wait = min(2*wait, time.Second) {
		found, err := c.Runtime.Look(ctx, name)
		if err != nil {
			return nil, "", fmt.Errorf("the state of the sandbox is not known: %w", err)
		}
		reason := found.Reason
		switch found.State {
		case box.Gone:
			return nil, cmp.Or(reason, "it does not exist"), nil
		case box.Running:
			first.Base = found.Address
			health, err := sandbox.Call[sandbox.Health](ctx, first, "health", struct{}{})
			if err == nil && health.Protocol != sandbox.Protocol {
				return nil, fmt.Sprintf(otherVersion, health.Protocol, sandbox.Protocol), nil
			}
			if err == nil {
				return &sandbox.Client{Base: found.Address, Key: first.Key, HTTP: c.HTTP}, "", nil
			}
			reason = "its daemon does not answer"
		}
		if ctx.Err() != nil {
			return nil, "", ctx.Err()
		}
		if c.Now().After(until) {
			return nil, "it is not ready in time: " + cmp.Or(reason, "the runtime gives no reason"), nil
		}
		if slow != nil && c.Now().After(noticed) {
			slow()
			slow = nil
		}
		c.Sleep(ctx, wait)
	}
}

func (one *session) gone(ctx context.Context, reason string) error {
	one.reach(nil)
	if err := one.Runtime.Delete(ctx, one.row.Name); err != nil {
		return fmt.Errorf("the old sandbox is not removed: %w", err)
	}
	_, err := one.DB.Exec(ctx, "update sandboxes set name = '', lost = $3 where conversation_id = $1 and name = $2", one.row.Conversation, one.row.Name, reason)
	one.Log.Info("sandbox ended", "sandbox", one.row.Name, "conversation", one.row.Conversation, "reason", reason)
	one.row.Name, one.row.Lost = "", reason
	return err
}

const (
	renewed = "This is a new sandbox: the previous one is gone (%s), and its checkouts were restored as they were last stored%s. Gone with it: git-ignored setup files (such as .env files, node_modules and build output), the Docker state (images, containers, volumes and build cache), processes and dev servers. Run the repositories' setup again."
	unsaved = ", at %s UTC; look at git status before you go on, later changes are lost"
)

func (one *session) told(ctx context.Context) error {
	if len(one.checkouts) == 0 || one.row.Lost == "" {
		return nil
	}
	since := ""
	if one.row.UsedAt.After(one.row.SavedAt) {
		since = fmt.Sprintf(unsaved, one.row.SavedAt.UTC().Format("15:04"))
	}
	return one.tell(ctx, one.row.Conversation, fmt.Sprintf(renewed, strings.TrimSuffix(one.row.Lost, "."), since))
}

func (s *Service) tell(ctx context.Context, conversation, news string) error {
	return tell(ctx, s.DB, conversation, news)
}

func tell(ctx context.Context, q db.Querier, conversation, news string) error {
	_, err := q.Exec(ctx, "update sandboxes set news = case when told = '' and news <> '' then news || E'\\n' || $2 else $2 end, told = '' where conversation_id = $1", conversation, news)
	return err
}

func (s *Service) news(ctx context.Context, r tool.Request) (string, error) {
	var news string
	err := s.DB.QueryRow(ctx, `update sandboxes set news = case when told in ('', $2) then news else '' end, told = case when told in ('', $2) and news <> '' then $2 else '' end
		where conversation_id = $1 returning news`, r.Conversation, commandID(r)).Scan(&news)
	return news, err
}
