package accounts_test

import (
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"lumi/e2e/rig"
	"lumi/internal/accounts"
	"lumi/internal/db"
	"lumi/internal/db/dbtest"
	"lumi/internal/secretbox"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

const (
	good   = "a synthetic password"
	person = "colleague@example.com"
)

type bench struct {
	*testing.T
	*accounts.Store
	db    *db.DB
	clock *rig.Clock
}

func newBench(t *testing.T) bench {
	t.Helper()
	d, clock := dbtest.New(t), &rig.Clock{}
	return bench{T: t, Store: accounts.New(d, clock.Now), db: d, clock: clock}
}

func (b bench) must(err error) {
	b.Helper()
	if err != nil {
		b.Fatal(err)
	}
}

func (b bench) add(name string, admin bool) accounts.Session {
	b.Helper()
	b.must(b.Add(b.Context(), "test", name, good, admin))
	return b.signIn(name, good)
}

func (b bench) signIn(name, password string) accounts.Session {
	b.Helper()
	token, err := b.SignIn(b.Context(), name, password)
	b.must(err)
	return b.session(token)
}

func (b bench) signInWithProvider(email string) accounts.Session {
	b.Helper()
	token, err := b.SignInWithProvider(b.Context(), email)
	b.must(err)
	return b.session(token)
}

func (b bench) session(token string) accounts.Session {
	b.Helper()
	s, err := b.Session(b.Context(), token)
	b.must(err)
	return s
}

func (b bench) sessions() (n int) {
	b.Helper()
	b.must(b.db.QueryRow(b.Context(), "select count(*) from sessions").Scan(&n))
	return n
}

func (b bench) changes() string {
	b.Helper()
	box, err := secretbox.New(strings.Repeat("0a", 32))
	b.must(err)
	all, err := settings.New(b.db, box).Changes(b.Context(), 200)
	b.must(err)
	var out []string
	for _, c := range all {
		out = append(out, c.Actor+" "+c.Action+" "+c.Target+" "+string(c.Detail))
	}
	return strings.Join(out, "\n")
}

func TestAWrongPasswordAnUnknownNameAndADisabledAccountLookAlike(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-2")
	b := newBench(t)
	first := b.add("first", true)
	off := b.add("off", false)
	b.signInWithProvider(person)
	b.must(b.SetDisabled(t.Context(), first.Account, off.ID, true))
	b.signIn("first", good)
	attempts := map[string][2]string{
		"wrong password": {"first", "not the password"}, "unknown": {"nobody", good}, "disabled": {"off", good},
		"only single sign-on": {person, ""}, "no name": {"", ""}, "no text": {"a\x00b\xff", good},
	}
	for what, a := range attempts {
		start := time.Now()
		if _, err := b.SignIn(t.Context(), a[0], a[1]); !errors.Is(err, accounts.ErrWrong) || time.Since(start) < accounts.RefusalTakes {
			t.Errorf("%s: %v after %v", what, err, time.Since(start))
		}
	}
	record := b.changes()
	for _, want := range []string{"anonymous admin.login.failed first", "anonymous admin.login.failed off", "first admin.login first", "sso:" + person + " admin.login.oidc"} {
		if !strings.Contains(record, want) {
			t.Errorf("the record lacks %q:\n%s", want, record)
		}
	}
	if strings.Contains(record, "nobody") {
		t.Error("the record names an account that does not exist")
	}
}

func TestSessionsEnd(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-6", "UIX-39")
	b := newBench(t)
	began := time.Now()
	admin := b.add("admin", true)
	one, two := b.add("member", false), b.signIn("member", good)

	b.must(b.SignOut(t.Context(), one, false))
	if n := b.sessions(); n != 2 {
		t.Fatalf("%d sessions after one of three signed out", n)
	}
	b.signIn("member", good)
	b.must(b.SignOut(t.Context(), two, true))
	if n := b.sessions(); n != 1 {
		t.Fatalf("%d sessions after signing out everywhere; the administrator's stays", n)
	}

	member := b.signIn("member", good)
	b.must(b.ChangePassword(t.Context(), member.Account, good, good+" 2"))
	if n := b.sessions(); n != 1 {
		t.Fatalf("%d sessions after a new password", n)
	}
	b.signIn("member", good+" 2")
	b.must(b.SetDisabled(t.Context(), admin.Account, member.ID, true))
	if n := b.sessions(); n != 1 {
		t.Fatalf("%d sessions after disabling the account", n)
	}

	var left time.Duration
	b.must(b.db.QueryRow(t.Context(), "select expires_at - now() from sessions").Scan(&left))
	if left > 12*time.Hour || left+time.Since(began) < 12*time.Hour {
		t.Errorf("%v are left of a session that began within the last %v", left, time.Since(began))
	}
	token, err := b.SignIn(t.Context(), "admin", good)
	b.must(err)
	_, err = b.db.Exec(t.Context(), "update sessions set expires_at = now()")
	b.must(err)
	if _, err := b.Session(t.Context(), token); !errors.Is(err, db.ErrNotFound) {
		t.Errorf("a session that ran out: %v", err)
	}
}

func TestAPasswordIsChangedOnlyWithTheCurrentOne(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-12")
	b := newBench(t)
	who := b.add("member", false)
	fresh := []string{good + " of one", good + " of two"}
	errs := make([]error, len(fresh))
	var both sync.WaitGroup
	for i := range fresh {
		both.Go(func() { errs[i] = b.ChangePassword(t.Context(), who.Account, good, fresh[i]) })
	}
	both.Wait()
	if (errs[0] == nil) == (errs[1] == nil) {
		t.Fatalf("two changes at the same time: %v and %v", errs[0], errs[1])
	}
	for i, err := range errs {
		if _, wrong := b.SignIn(t.Context(), "member", fresh[i]); (wrong == nil) != (err == nil) {
			t.Errorf("change %d said %v, and signing in with it %v", i, err, wrong)
		}
	}
}

func TestAnAccountIsChangedByAnotherAdministrator(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-10", "UIX-12", "UIX-39")
	b := newBench(t)
	admin := b.add("admin", true)
	token, err := b.SignInWithProvider(t.Context(), person)
	b.must(err)
	guest := b.session(token)
	if guest.Admin || !guest.Single {
		t.Fatalf("a first single sign-on made %+v", guest.Account)
	}
	b.must(b.SetAdmin(t.Context(), admin.Account, guest.ID, true))
	if !b.session(token).Admin {
		t.Error("the new role does not count with the next request")
	}
	b.must(b.SetDisabled(t.Context(), admin.Account, guest.ID, true))
	if _, err := b.Session(t.Context(), token); err == nil {
		t.Error("a disabled account keeps its session")
	}
	if _, err := b.SignInWithProvider(t.Context(), person); !errors.Is(err, accounts.ErrDisabled) {
		t.Errorf("a disabled account signs in: %v", err)
	}
	b.must(b.SetDisabled(t.Context(), admin.Account, guest.ID, false))
	b.signInWithProvider(person)

	for what, err := range map[string]error{
		"own role":            b.SetAdmin(t.Context(), admin.Account, admin.ID, false),
		"disabling oneself":   b.SetDisabled(t.Context(), admin.Account, admin.ID, true),
		"a short password":    b.Add(t.Context(), "test", "short", strings.Repeat("ü", 11), false),
		"a long name":         b.Add(t.Context(), "test", strings.Repeat("n", 65), good, false),
		"a name with a space": b.Add(t.Context(), "test", "two words", good, false),
		"a taken name":        b.Add(t.Context(), "test", "admin", good, false),
		"a wrong password":    b.ChangePassword(t.Context(), admin.Account, "not the password", good),
	} {
		_, invalid := errors.AsType[*settings.Invalid](err)
		_, taken := errors.AsType[*settings.Conflict](err)
		if !invalid && !taken {
			t.Errorf("%s: %v", what, err)
		}
	}
	b.must(b.Add(t.Context(), "test", strings.Repeat("n", 64), strings.Repeat("ü", 12), false))
	if err := b.SetAdmin(t.Context(), admin.Account, 999, true); !errors.Is(err, db.ErrNotFound) {
		t.Errorf("an unknown account: %v", err)
	}
	all, err := b.All(t.Context())
	b.must(err)
	if len(all) != 3 || all[0].Name != "admin" || all[1].Name != person || all[1].SignedInAt == nil || all[2].SignedInAt != nil {
		t.Errorf("the accounts are %+v", all)
	}
	record := b.changes()
	for _, want := range []string{"admin admin.grant " + person, "admin admin.disable " + person, "admin admin.enable " + person} {
		if !strings.Contains(record, want) {
			t.Errorf("the record lacks %q:\n%s", want, record)
		}
	}
}

func TestAForgottenPasswordIsReplaced(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-54")
	b := newBench(t)
	const next = good + " 2"
	admin, member, off := b.add("admin", true), b.add("member", false), b.add("off", false)
	b.must(b.SetDisabled(t.Context(), admin.Account, off.ID, true))
	guest := b.signInWithProvider(person)
	for range 5 {
		b.SignIn(t.Context(), "member", "not the password")
	}
	b.must(b.SetPassword(t.Context(), admin.Account, member.ID, next))
	b.must(b.SetPassword(t.Context(), admin.Account, off.ID, next))
	if n := b.sessions(); n != 2 {
		t.Errorf("%d sessions, want those of the administrator and of single sign-on", n)
	}
	for _, name := range []string{"member", "off"} {
		if _, err := b.SignIn(t.Context(), name, good); !errors.Is(err, accounts.ErrWrong) {
			t.Errorf("the forgotten password of %s: %v", name, err)
		}
	}
	if b.signIn("member", next).Admin {
		t.Error("a new password makes a member an administrator")
	}
	if _, err := b.SignIn(t.Context(), "off", next); !errors.Is(err, accounts.ErrWrong) {
		t.Errorf("a new password lets a disabled account in: %v", err)
	}
	if err := b.SetPassword(t.Context(), admin.Account, guest.ID, next); !errors.Is(err, db.ErrNotFound) {
		t.Errorf("a password for single sign-on: %v", err)
	}
	b.signInWithProvider(person)
	if err := b.SetPassword(t.Context(), admin.Account, admin.ID, next); err == nil {
		t.Error("one's own password is replaced without the current one")
	}
	if record := b.changes(); !strings.Contains(record, "admin admin.password member") || strings.Contains(record, next) {
		t.Errorf("the record:\n%s", record)
	}
}

func TestAnImportedPasswordWorksAndNoneIsStoredReadable(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-12")
	b := newBench(t)
	_, err := b.db.Exec(t.Context(), "insert into accounts (name, password, admin) values ('old', $1, true)",
		"scrypt$16384$8$1$ABEiM0RVZneImaq7zN3u/w==$/+FgFNkyRHxA4B/MpeyHo2I4hw/Kyhml0I2yny/R5plEpJ0saV8tMBEugMNP19UMUwGkPS9T3fQW5K7WJt270w==")
	b.must(err)
	old := b.signIn("old", "synthetic password of the import")
	b.must(b.ChangePassword(t.Context(), old.Account, "synthetic password of the import", good))
	b.signIn("old", good)
	var stored string
	b.must(b.db.QueryRow(t.Context(), "select password from accounts").Scan(&stored))
	if !strings.HasPrefix(stored, "scrypt$16384$8$1$") || strings.Contains(stored, good) {
		t.Errorf("stored as %q", stored)
	}
	if strings.Contains(b.changes(), good) {
		t.Error("the record holds the password")
	}
}

func TestTheTerminalLetsSomebodyInAgain(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-11")
	b := newBench(t)
	password, err := b.Rescue(t.Context(), "terminal", "first")
	b.must(err)
	first := b.signIn("first", password)
	if !first.Admin || len(password) < accounts.ShortestPassword {
		t.Fatalf("made %+v with %d characters", first.Account, len(password))
	}
	second := b.add("second", true)
	b.must(b.SetAdmin(t.Context(), second.Account, first.ID, false))
	b.must(b.SetDisabled(t.Context(), second.Account, first.ID, true))
	again, err := b.Rescue(t.Context(), "terminal", "first")
	b.must(err)
	if again == password {
		t.Error("the password is the old one")
	}
	if back := b.signIn("first", again); !back.Admin || back.ID != first.ID {
		t.Errorf("came back as %+v", back.Account)
	}
	if _, err := b.Rescue(t.Context(), "terminal", "two words"); err == nil {
		t.Error("made an account with an impossible name")
	}
}

func TestFiveFailuresLockAName(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-38")
	b := newBench(t)
	b.must(b.Add(t.Context(), "test", "admin", good, true))
	try := func(password string) error {
		_, err := b.SignIn(t.Context(), "admin", password)
		return err
	}
	for i := range 5 {
		if err := try("not the password"); !errors.Is(err, accounts.ErrWrong) {
			t.Fatalf("failure %d: %v", i+1, err)
		}
		b.clock.Advance(time.Minute)
	}
	if err := try(good); !errors.Is(err, accounts.ErrLocked) {
		t.Fatalf("the right password after five failures: %v", err)
	}
	b.clock.Advance(9 * time.Minute)
	if err := try(good); !errors.Is(err, accounts.ErrLocked) {
		t.Fatalf("14 minutes after the first failure: %v", err)
	}
	b.clock.Advance(time.Minute + time.Second)
	b.must(try(good))
	b.must(try(good))
	if err := try("not the password"); !errors.Is(err, accounts.ErrWrong) {
		t.Fatal(err)
	}
	if err := try(good); !errors.Is(err, accounts.ErrLocked) {
		t.Errorf("four failures of the last 15 minutes and one more: %v", err)
	}
	if n := strings.Count(b.changes(), "admin.login.locked"); n != 2 {
		t.Errorf("the record names the lock %d times", n)
	}
}

func TestFourPasswordsAreCheckedAtATime(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-38")
	b := newBench(t)
	const people = 40
	results := make([]error, people)
	var all sync.WaitGroup
	start := make(chan struct{})
	for i := range people {
		all.Go(func() {
			<-start
			_, results[i] = b.SignIn(t.Context(), "nobody-"+strings.Repeat("x", i), good)
		})
	}
	close(start)
	all.Wait()
	busy := 0
	for _, err := range results {
		if errors.Is(err, accounts.ErrBusy) {
			busy++
		} else if !errors.Is(err, accounts.ErrWrong) {
			t.Error(err)
		}
	}
	if busy == 0 {
		t.Errorf("all of %d passwords were checked at once", people)
	}
	if _, err := b.SignIn(t.Context(), "nobody", good); !errors.Is(err, accounts.ErrWrong) {
		t.Errorf("afterwards: %v", err)
	}
}

func TestATokenIsShownOnceAndEndsWhenItIsDeleted(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-29")
	b := newBench(t)
	token, err := b.NewToken(t.Context(), "admin", "harness")
	b.must(err)
	if name, err := b.TokenName(t.Context(), token); err != nil || name != "harness" {
		t.Fatalf("the token is %q's: %v", name, err)
	}
	var readable bool
	b.must(b.db.QueryRow(t.Context(), "select strpos(t::text, $1) > 0 from api_tokens t", strings.TrimPrefix(token, "lumi_")).Scan(&readable))
	if readable {
		t.Error("the token is stored readable")
	}
	if _, err := b.NewToken(t.Context(), "admin", "harness"); err == nil {
		t.Error("two tokens have one name")
	}
	session, err := b.SignInWithProvider(t.Context(), person)
	b.must(err)
	for _, wrong := range []string{"", session, token + "x"} {
		if name, err := b.TokenName(t.Context(), wrong); !errors.Is(err, db.ErrNotFound) {
			t.Errorf("%q is the token of %q: %v", wrong, name, err)
		}
	}
	all, err := b.Tokens(t.Context())
	b.must(err)
	if len(all) != 1 || all[0].CreatedBy != "admin" {
		t.Fatalf("the tokens are %+v", all)
	}
	b.must(b.DeleteToken(t.Context(), "admin", all[0].ID))
	if _, err := b.TokenName(t.Context(), token); !errors.Is(err, db.ErrNotFound) {
		t.Errorf("a deleted token works: %v", err)
	}
	if err := b.DeleteToken(t.Context(), "admin", all[0].ID); !errors.Is(err, db.ErrNotFound) {
		t.Errorf("deleted twice: %v", err)
	}
	record := b.changes()
	if strings.Contains(record, token) || !strings.Contains(record, "admin token.create harness") || !strings.Contains(record, "admin token.delete harness") {
		t.Errorf("the record is\n%s", record)
	}
}

func TestAnInstallationLinkWorksOnce(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "UIX-13", "UIX-39")
	b := newBench(t)
	began := time.Now()
	link, err := b.NewInstallLink(t.Context())
	b.must(err)
	var left time.Duration
	b.must(b.db.QueryRow(t.Context(), "select expires_at - now() from install_links").Scan(&left))
	if left > 10*time.Minute || left+time.Since(began) < 10*time.Minute {
		t.Errorf("%v are left of a link that is at most %v old", left, time.Since(began))
	}
	for i, want := range []bool{true, false} {
		if ok, err := b.UseInstallLink(t.Context(), link); err != nil || ok != want {
			t.Errorf("use %d: %v (%v)", i+1, ok, err)
		}
	}
	late, err := b.NewInstallLink(t.Context())
	b.must(err)
	_, err = b.db.Exec(t.Context(), "update install_links set expires_at = now()")
	b.must(err)
	if ok, err := b.UseInstallLink(t.Context(), late); err != nil || ok {
		t.Errorf("a link that ran out: %v (%v)", ok, err)
	}
}
