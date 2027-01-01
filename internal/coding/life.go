package coding

import (
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/internal/coding/box"
	"lumi/internal/coding/depot"
	"lumi/internal/db"
	"lumi/internal/run"
	"lumi/internal/sandbox"
	"lumi/internal/tool"
)

const (
	allBusy   = "all %d sandboxes are in use by other threads right now. Try again in a few minutes, or tell the user that the work has to wait"
	atWork    = "exists (select 1 from runs r where r.conversation_id = s.conversation_id and r.state in ('queued', 'working'))"
	forIdling = "it was not used for an hour"
	forOther  = "another thread needed its place"
	unstored  = "its changes could not be stored for a day"
	mostTold  = 4000
)

func Installation(ctx context.Context, d *db.DB) (id string, err error) {
	err = d.QueryRow(ctx, "select id from installation").Scan(&id)
	return id, err
}

func (one *session) make(ctx context.Context, r tool.Request, project string) error {
	installation, err := Installation(ctx, one.DB)
	if err != nil {
		return err
	}
	name := "lumi-" + installation + "-" + strings.ToLower(rand.Text()[:10])
	one.making.Lock()
	err = one.reserve(ctx, r, name, project)
	one.making.Unlock()
	if err != nil {
		return err
	}
	if err := one.told(ctx); err != nil {
		return err
	}
	made := box.Spec{Name: name, Key: one.Key(name)}
	if one.row.Cache != nil {
		made.Cache = *one.row.Cache
	}
	if err := one.Runtime.Create(ctx, made); err != nil {
		if ctx.Err() == nil {
			err = errors.Join(err, one.gone(ctx, err.Error()))
		}
		return fmt.Errorf("the sandbox could not be made: %w", err)
	}
	one.Log.Info("sandbox made", "sandbox", name, "conversation", one.row.Conversation, "run", r.Run, "cache", made.Cache)
	return nil
}

func (one *session) reserve(ctx context.Context, r tool.Request, name, project string) error {
	for {
		var count int
		if err := one.DB.QueryRow(ctx, "select count(*) from sandboxes where name <> ''").Scan(&count); err != nil {
			return err
		}
		if count < one.Most {
			break
		}
		if freed, err := one.evict(ctx); err != nil || !freed {
			return errors.Join(err, fmt.Errorf(allBusy, one.Most))
		}
	}
	cache, err := one.cacheFor(ctx, r, project)
	if err != nil {
		return err
	}
	one.row.Name, one.row.MadeAt, one.row.Cache = name, one.Now(), cache
	_, err = one.DB.Exec(ctx, "update sandboxes set name = $2, made_at = $3, cache = $4 where conversation_id = $1", one.row.Conversation, name, one.row.MadeAt, cache)
	return err
}

func (s *Service) evict(ctx context.Context) (freed bool, err error) {
	idle, err := db.Strings(ctx, s.DB, "select conversation_id::text from sandboxes s where name <> '' and not "+atWork+" order by used_at")
	if err != nil {
		return false, err
	}
	for _, conversation := range idle {
		if freed, err := s.retire(ctx, conversation, forOther, 0); err != nil || freed {
			return freed, err
		}
	}
	return false, nil
}

func (s *Service) retire(ctx context.Context, conversation, reason string, unusedFor time.Duration) (gone bool, err error) {
	p := s.place(conversation)
	if !p.tryLock() {
		return false, nil
	}
	defer p.unlock()
	one, err := s.load(ctx, conversation)
	if err != nil || one.row.Name == "" || s.Now().Sub(one.row.UsedAt) < unusedFor {
		return false, err
	}
	if busy, err := one.atWork(ctx); err != nil || busy {
		return false, err
	}
	there, err := one.connected(ctx)
	if there {
		err = one.save(ctx)
	}
	if err != nil {
		if min(s.Now().Sub(one.row.SavedAt), s.Now().Sub(one.row.MadeAt)) < giveUpAfter {
			s.Log.Warn("sandbox kept because its changes are not stored", "sandbox", one.row.Name, "conversation", conversation, "error", err)
			return false, nil
		}
		reason = unstored
	}
	if one.row.Name == "" {
		return true, nil
	}
	return true, one.gone(ctx, reason)
}

func (one *session) cacheFor(ctx context.Context, r tool.Request, project string) (*string, error) {
	var provided bool
	if err := one.DB.QueryRow(ctx, "select exists (select 1 from provided_files where conversation_id = $1)", one.row.Conversation).Scan(&provided); err != nil || provided {
		return nil, err
	}
	if len(one.checkouts) > 0 {
		project = one.checkouts[0].ProjectID
	}
	free, err := db.All[struct {
		Name     string   `db:"name"`
		Projects []string `db:"projects"`
	}](ctx, one.DB, `select name, projects from sandbox_caches c where $1 = any(projects) and used_at > $2
		and not exists (select 1 from sandboxes s where s.cache = c.name and s.name <> '') order by used_at desc limit 5`, project, one.Now().Add(-keepCache))
	if err != nil {
		return nil, err
	}
next:
	for _, c := range free {
		for _, other := range c.Projects {
			if found, err := one.Publisher.Find(ctx, caller(r), other); err != nil || found.ID != other {
				continue next
			}
		}
		_, err := one.DB.Exec(ctx, "update sandbox_caches set used_at = $2 where name = $1", c.Name, one.Now())
		return &c.Name, err
	}
	name := strings.Replace(one.row.Conversation, "-", "", -1)[:8] + strings.ToLower(rand.Text()[:8])
	name = "lumi-cache-" + name
	_, err = one.DB.Exec(ctx, "insert into sandbox_caches (name, projects, used_at) values ($1, array[$2], $3)", name, project, one.Now())
	return &name, err
}

func (one *session) leaveCache(ctx context.Context, q db.Querier) error {
	if one.row.Cache == nil {
		return nil
	}
	_, err := q.Exec(ctx, "update sandbox_caches set used_at = 'epoch' where name = $1", *one.row.Cache)
	return err
}

func (one *session) remote(c Caller, id, url string) depot.Remote {
	return depot.Remote{URL: url, Login: func(ctx context.Context) (string, string, error) {
		found, err := one.Publisher.Find(ctx, c, id)
		if err != nil {
			return "", "", err
		}
		return found.Login(ctx)
	}, Lacks: func(ctx context.Context) string {
		found, err := one.Publisher.Find(ctx, c, id)
		if err != nil {
			return ""
		}
		return found.Lacks(ctx)
	}}
}

func (one *session) bring(ctx context.Context, r tool.Request) error {
	for i, c := range one.checkouts {
		if c.Placed == one.row.Name {
			continue
		}
		err := one.put(ctx, r, c)
		if err == nil {
			err = one.placed(ctx, "checkouts", c.ProjectID)
		}
		if err != nil {
			return fmt.Errorf("%s could not be brought into the sandbox: %w", c.Name, err)
		}
		one.checkouts[i].Placed = one.row.Name
	}
	if err := one.bringDependencies(ctx, r); err != nil {
		return err
	}
	return one.bringAttachments(ctx, r)
}

func (one *session) put(ctx context.Context, r tool.Request, c checkout) error {
	base, err := one.Depot.Again(ctx, one.remote(caller(r), c.ProjectID, c.URL), c.Branch, c.Base)
	if err != nil {
		return err
	}
	open, drop, err := one.Depot.Bundle(ctx, base)
	if err != nil {
		return err
	}
	defer drop()
	in := sandbox.Import{Name: c.Name, URL: c.URL, Branch: c.Branch, Base: c.Base, Shallow: base.Shallow}
	if _, err := sandbox.Upload[struct{}](ctx, one.client, "import", in, open); err != nil {
		return one.lost(err)
	}
	if c.Changes != "" {
		var bundle []byte
		if err := one.DB.QueryRow(ctx, "select bundle from checkouts where conversation_id = $1 and name = $2", one.row.Conversation, c.Name).Scan(&bundle); err != nil {
			return err
		}
		if _, err := sandbox.Upload[struct{}](ctx, one.client, "restore", sandbox.Restore{Name: c.Name, Commit: c.Changes}, func() (io.ReadCloser, error) { return io.NopCloser(bytes.NewReader(bundle)), nil }); err != nil {
			return one.lost(err)
		}
	}
	return nil
}

func (one *session) placed(ctx context.Context, table, project string) error {
	if err := one.mark(ctx, project); err != nil {
		return err
	}
	_, err := one.DB.Exec(ctx, "update "+table+" set placed = $3 where conversation_id = $1 and project_id = $2", one.row.Conversation, project, one.row.Name)
	return err
}

func (one *session) mark(ctx context.Context, project string) error {
	if one.row.Cache == nil {
		return nil
	}
	_, err := one.DB.Exec(ctx, "update sandbox_caches set projects = array_append(projects, $2) where name = $1 and not $2 = any(projects)", *one.row.Cache, project)
	return err
}

func (one *session) save(ctx context.Context) error {
	began := one.Now()
	var failed []error
	for _, c := range one.checkouts {
		if c.Placed != one.row.Name {
			continue
		}
		problem, err := one.saveOne(ctx, c)
		if err != nil {
			failed = append(failed, fmt.Errorf("%s: %w", c.Name, err))
			continue
		}
		if problem == c.Problem {
			continue
		}
		if _, err := one.DB.Exec(ctx, "update checkouts set problem = $3 where conversation_id = $1 and name = $2", one.row.Conversation, c.Name, problem); err != nil {
			return err
		}
		if problem != "" {
			if err := one.tell(ctx, one.row.Conversation, problem); err != nil {
				return err
			}
		}
	}
	if len(failed) > 0 {
		return errors.Join(failed...)
	}
	_, err := one.DB.Exec(ctx, "update sandboxes set saved_at = $2 where conversation_id = $1", one.row.Conversation, began)
	return err
}

const (
	notStored = "The changes of %s are not stored, and are lost when the sandbox ends: %s."
	leftOut   = "Left out when the changes of %s were stored, because of their size or as a repository of their own: %s. They are lost when the sandbox ends."
)

func short(text string) string {
	if text = plain(text); len(text) > mostTold {
		text = strings.ToValidUTF8(text[:mostTold], "") + "…"
	}
	return text
}

func (one *session) saveOne(ctx context.Context, c checkout) (problem string, err error) {
	work, packed, bundle, err := one.take(ctx, c, c.Changes)
	refused, bad := errors.AsType[*depot.Refused](err)
	f, no := errors.AsType[*sandbox.Failure](err)
	switch {
	case bad:
		return fmt.Sprintf(notStored, c.Name, refused.Reason), nil
	case no && (f.Code == sandbox.TooLarge || f.Code == sandbox.NoSpace):
		return fmt.Sprintf(notStored, c.Name, short(f.Message)), nil
	case err != nil:
		return "", err
	}
	if len(packed.LeftOut) > 0 {
		problem = fmt.Sprintf(leftOut, c.Name, short(strings.Join(packed.LeftOut, ", ")))
	}
	if packed.Same {
		return problem, nil
	}
	if work != nil {
		defer work.Close()
	}
	return problem, one.keep(ctx, c, work, bundle)
}

func (one *session) keep(ctx context.Context, c checkout, work *depot.Work, bundle []byte) error {
	changes, tree := "", ""
	if work != nil {
		changes, tree = work.Commit, work.Tree
	}
	_, err := one.DB.Exec(ctx, "update checkouts set changes = $4, tree = $5, bundle = $6 where conversation_id = $1 and name = $2 and placed = $3",
		one.row.Conversation, c.Name, one.row.Name, changes, tree, bundle)
	return err
}

func (one *session) newest(ctx context.Context) (who Caller, err error) {
	err = one.DB.QueryRow(ctx, "select team_id, channel_id, id::text from runs where conversation_id = $1 order by created_at desc limit 1", one.row.Conversation).Scan(&who.Team, &who.Channel, &who.Run)
	if errors.Is(err, pgx.ErrNoRows) {
		err = nil
	}
	return who, err
}

func (one *session) take(ctx context.Context, c checkout, have string) (*depot.Work, sandbox.Packed, []byte, error) {
	packed, bundle, err := one.client.Pack(ctx, sandbox.Pack{Name: c.Name, Have: have}, depot.MostBytes)
	if err != nil || packed.Same || !packed.Changed {
		return nil, packed, nil, one.lost(err)
	}
	who, err := one.newest(ctx)
	if err != nil {
		return nil, packed, nil, err
	}
	base, err := one.Depot.Again(ctx, one.remote(who, c.ProjectID, c.URL), c.Branch, c.Base)
	if err != nil {
		return nil, packed, nil, err
	}
	work, err := one.Depot.Check(ctx, base, bundle, packed.Commit)
	return work, packed, bundle, err
}

func (one *session) atWork(ctx context.Context) (busy bool, err error) {
	err = one.DB.QueryRow(ctx, "select "+atWork+" from sandboxes s where conversation_id = $1", one.row.Conversation).Scan(&busy)
	return busy, err
}

func (one *session) connected(ctx context.Context) (bool, error) {
	if one.row.Name == "" || one.client != nil {
		return one.row.Name != "", nil
	}
	reason, err := one.await(ctx, "")
	if err == nil && reason != "" {
		return false, one.gone(ctx, reason)
	}
	return err == nil, err
}

func (s *Service) settle(ctx context.Context, conversation, ended string) error {
	one, err := s.load(ctx, conversation)
	if errors.Is(err, db.ErrNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	if there, err := one.connected(ctx); err != nil || !there {
		return err
	}
	if ended == "" {
		busy, err := one.atWork(ctx)
		if err != nil {
			return err
		}
		if !busy {
			ended, _, _ = strings.Cut(one.row.Command, ":")
		}
	}
	if ended != "" {
		if _, err := sandbox.Call[struct{}](ctx, one.client, "stop-run", sandbox.StopRun{Run: ended}); err != nil {
			return one.lost(err)
		}
	}
	return one.save(ctx)
}

func (s *Service) runEnded(ctx context.Context, r run.Run) {
	p := s.place(r.ConversationID)
	if p.lock(ctx) != nil {
		return
	}
	defer p.unlock()
	p.admitted = ""
	_, err := s.DB.Exec(ctx, "update sandboxes set used_at = $2 where conversation_id = $1", r.ConversationID, s.Now())
	if err == nil {
		err = s.settle(ctx, r.ConversationID, r.ID)
	}
	if err != nil && ctx.Err() == nil {
		s.Log.Error("changes not stored after the run; the next attempt follows", "run", r.ID, "conversation", r.ConversationID, "error", err)
	}
}

func (s *Service) Sweep(ctx context.Context) {
	for _, step := range []func(context.Context) error{s.saveDue, s.retireIdle, s.removeOrphans, s.forgetOld} {
		if err := step(ctx); err != nil && ctx.Err() == nil {
			s.Log.Error("sandboxes not tidied", "error", err)
		}
	}
}

func (s *Service) saveDue(ctx context.Context) error {
	due, err := db.Strings(ctx, s.DB, `select conversation_id::text from sandboxes s where name <> ''
		and (used_at > saved_at and not `+atWork+` or saved_at < $1 and `+atWork+")", s.Now().Add(-saveEvery))

	if err != nil {
		return err
	}
	for _, conversation := range due {
		p := s.place(conversation)
		if !p.tryLock() {
			continue
		}
		err := s.settle(ctx, conversation, "")
		p.unlock()
		if err != nil && ctx.Err() == nil {
			s.Log.Warn("changes not stored; the next attempt follows", "conversation", conversation, "error", err)
		}
	}
	return nil
}

func (s *Service) retireIdle(ctx context.Context) error {
	idle, err := db.Strings(ctx, s.DB, "select conversation_id::text from sandboxes s where name <> '' and used_at < $1 and not "+atWork+`
		and not exists (select 1 from followed f join publications p using (conversation_id, project_id) where f.conversation_id = s.conversation_id and f.running and p.pushed_at > $2)`,
		s.Now().Add(-idleAfter), s.Now().Add(-longestPipeline))

	for _, conversation := range idle {
		if _, one := s.retire(ctx, conversation, forIdling, idleAfter); one != nil {
			err = errors.Join(err, one)
		}
	}
	return err
}

func (s *Service) removeOrphans(ctx context.Context) error {
	there, err := s.Runtime.List(ctx)
	if err != nil {
		return err
	}
	known, err := db.Strings(ctx, s.DB, "select name from sandboxes where name <> ''")
	if err != nil {
		return err
	}
	ours := map[string]bool{}
	for _, name := range known {
		ours[name] = true
	}
	for _, name := range there {
		if ours[name] {
			continue
		}
		if err := s.Runtime.Delete(ctx, name); err != nil {
			return err
		}
		s.Log.Warn("sandbox removed that no thread uses", "sandbox", name)
	}
	return nil
}

func (s *Service) forgetOld(ctx context.Context) error {
	if _, err := s.DB.Exec(ctx, `with old as (delete from sandboxes where name = '' and used_at < $1 returning conversation_id)
		update publications p set base = '' from old where p.conversation_id = old.conversation_id`, s.Now().Add(-keepWork)); err != nil {
		return err
	}
	old, err := db.Strings(ctx, s.DB, `select name from sandbox_caches c where used_at < $1
		and not exists (select 1 from sandboxes s where s.cache = c.name and s.name <> '')`, s.Now().Add(-keepCache))

	if err != nil {
		return err
	}
	for _, name := range old {
		if err := s.Runtime.DropCache(ctx, name); err != nil {
			return err
		}
		if _, err := s.DB.Exec(ctx, "delete from sandbox_caches where name = $1", name); err != nil {
			return err
		}
	}
	return nil
}
