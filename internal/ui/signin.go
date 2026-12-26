package ui

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"time"

	"lumi/internal/accounts"
	"lumi/internal/db"
	"lumi/internal/oidc"
)

const attemptLasts = 10 * time.Minute

func (u *UI) addSignIn() {
	u.mux.HandleFunc("GET /style.css", u.style)
	u.on("GET /login", anybody, u.login)
	u.on("POST /login", anybody, u.signIn)
	u.on("GET /login/oidc", anybody, u.startSingleSignOn)
	u.on("GET /login/oidc/callback", anybody, u.finishSingleSignOn)
	u.on("POST /logout", member, u.signOut)
	u.on("GET /account", member, u.account)
	u.on("POST /account/password", member, u.changePassword)
	u.on("POST /account/sign-out-everywhere", member, u.signOutEverywhere)
}

func (v *visit) identify() error {
	token := v.cookie(sessionCookie)
	if token == "" {
		return nil
	}
	s, err := v.Accounts.Session(v.Context(), token)
	if errors.Is(err, db.ErrNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	if !v.admits(s.Account) {
		return v.Accounts.SignOut(v.Context(), s, false)
	}
	v.Session = s
	return nil
}

func (u *UI) admits(a accounts.Account) bool {
	if a.Single {
		return u.SingleSignOn != nil && u.SingleSignOn.Allows(a.Name)
	}
	return u.Passwords
}

type loginPage struct {
	Passwords, SingleSignOn, First bool
	Next                           string
}

func (u *UI) login(v *visit) error {
	if err := v.identify(); err != nil {
		return err
	}
	if v.Session.Key != nil {
		return v.redirect(local(v.FormValue("next")))
	}
	return v.loginPage()
}

func (v *visit) loginPage() error {
	all, err := v.Accounts.All(v.Context())
	if err != nil {
		return err
	}
	return v.show("login", page{Title: "Sign in", Data: loginPage{v.Passwords, v.SingleSignOn != nil, len(all) == 0, v.FormValue("next")}})
}

func (u *UI) signIn(v *visit) error {
	if !u.Passwords {
		return &refusal{http.StatusForbidden, "Signing in with a password is turned off."}
	}
	token, err := u.Accounts.SignIn(v.Context(), v.PostFormValue("name"), v.PostFormValue("password"))
	if err != nil {
		return v.again(err, (*visit).loginPage)
	}
	return v.welcome(token, v.FormValue("next"))
}

func (v *visit) welcome(token, next string) error {
	v.setCookie(sessionCookie, token, int(accounts.SessionLasts.Seconds()))
	return v.redirect(local(next))
}

func local(to string) string {
	u, err := url.Parse(to)
	if err != nil || u.Scheme != "" || u.Host != "" || !strings.HasPrefix(u.Path, "/") || strings.HasPrefix(to, "//") || strings.Contains(to, `\`) {
		return "/"
	}
	return to
}

type attempt struct {
	oidc.Attempt
	Next  string
	Until time.Time
}

func (u *UI) startSingleSignOn(v *visit) error {
	if u.SingleSignOn == nil {
		return errMissing
	}
	to, a, err := u.SingleSignOn.Start(v.Context())
	if err != nil {
		return v.singleSignOnFailed(err)
	}
	raw, err := json.Marshal(attempt{a, v.FormValue("next"), u.Now().Add(attemptLasts)})
	if err != nil {
		return err
	}
	v.setCookie(attemptCookie, base64.RawURLEncoding.EncodeToString(raw), int(attemptLasts.Seconds()))
	return v.redirect(to)
}

func (u *UI) finishSingleSignOn(v *visit) error {
	if u.SingleSignOn == nil {
		return errMissing
	}
	var a attempt
	raw, _ := base64.RawURLEncoding.DecodeString(v.cookie(attemptCookie))
	json.Unmarshal(raw, &a)
	v.setCookie(attemptCookie, "", 0)
	code := v.FormValue("code")
	switch {
	case a.State == "" || v.FormValue("state") != a.State:
		return v.singleSignOnFailed(errors.New("this browser did not ask for it"))
	case u.Now().After(a.Until):
		return v.singleSignOnFailed(errors.New("it took longer than ten minutes"))
	case code == "":
		return v.singleSignOnFailed(errors.New("the provider refused: " + v.FormValue("error")))
	}
	email, err := u.SingleSignOn.Finish(v.Context(), a.Attempt, code)
	if err != nil {
		return v.singleSignOnFailed(err)
	}
	token, err := u.Accounts.SignInWithProvider(v.Context(), email)
	if err != nil {
		return v.again(err, (*visit).loginPage)
	}
	return v.welcome(token, a.Next)
}

func (v *visit) singleSignOnFailed(reason error) error {
	v.Log.Warn("single sign-on refused", "reason", reason)
	v.status, v.Problem = http.StatusUnauthorized, "Single sign-on failed. Try again, or ask an administrator."
	return v.loginPage()
}

func (u *UI) signOut(v *visit) error {
	if err := u.Accounts.SignOut(v.Context(), v.Session, false); err != nil {
		return err
	}
	return v.goodbye("You are signed out.")
}

func (v *visit) goodbye(notice string) error {
	v.setCookie(sessionCookie, "", 0)
	return v.done("/login", notice)
}

func (u *UI) account(v *visit) error {
	return v.show("account", page{Title: "Your account", Sub: v.Session.Name})
}

func (u *UI) signOutEverywhere(v *visit) error {
	if err := u.Accounts.SignOut(v.Context(), v.Session, true); err != nil {
		return err
	}
	return v.goodbye("You are signed out everywhere.")
}

func (u *UI) changePassword(v *visit) error {
	if v.Session.Single {
		return &refusal{http.StatusConflict, "This account signs in with single sign-on and has no password."}
	}
	err := u.Accounts.ChangePassword(v.Context(), v.Session.Account, v.PostFormValue("current"), v.PostFormValue("password"))
	if err != nil {
		return v.again(err, u.account)
	}
	return v.goodbye("Your password is changed. Sign in with the new one.")
}
