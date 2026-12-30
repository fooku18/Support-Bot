package ui

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"

	"lumi/internal/access"
	"lumi/internal/accounts"
	"lumi/internal/db"
	"lumi/internal/settings"
	"lumi/internal/slackapi"
	"lumi/internal/slacktransport"
)

type visit struct {
	*UI
	*http.Request
	w         http.ResponseWriter
	Session   accounts.Session
	Workspace settings.Workspace
	Problem   string
	status    int
}

type refusal struct {
	status int
	text   string
}

func (r *refusal) Error() string { return r.text }

var (
	errAnswered = errors.New("answered")
	errMissing  = &refusal{http.StatusNotFound, "There is nothing at this address."}
	pathValue   = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,80}$`)
	pathNames   = []string{"team", "channel", "id", "kind"}
)

func (v *visit) enter(who role) error {
	if who > anybody {
		if err := v.identify(); err != nil {
			return err
		}
		if v.Session.Key == nil {
			return v.toSignIn()
		}
		if who == admin && !v.Session.Admin {
			return &refusal{http.StatusForbidden, "Only administrators can do this."}
		}
	}
	if err := v.ParseForm(); err != nil {
		if _, large := errors.AsType[*http.MaxBytesError](err); large {
			return &refusal{http.StatusRequestEntityTooLarge, "This is too much text for one request."}
		}
		return &refusal{http.StatusBadRequest, "The form could not be read."}
	}
	for _, form := range []url.Values{v.Form, v.PostForm} {
		for _, values := range form {
			for i, text := range values {
				values[i] = strings.ReplaceAll(strings.ToValidUTF8(text, "\uFFFD"), "\x00", "")
			}
		}
	}
	return v.enterPlace()
}

func (v *visit) enterPlace() error {
	for _, name := range pathNames {
		if value := v.PathValue(name); value != "" && !pathValue.MatchString(value) {
			return errMissing
		}
	}
	team := v.PathValue("team")
	if team == "" {
		return nil
	}
	var err error
	v.Workspace, err = v.Settings.Workspace(v.Context(), team)
	if err == nil && !v.knowsChannel() {
		return db.ErrNotFound
	}
	return err
}

func (v *visit) toSignIn() error {
	if v.Method != http.MethodGet {
		return &refusal{http.StatusUnauthorized, "Sign in first."}
	}
	to := "/login"
	if v.URL.Path != "/" {
		to += "?" + url.Values{"next": {v.URL.RequestURI()}}.Encode()
	}
	v.redirect(to)
	return errAnswered
}

func (v *visit) redirect(to string) error {
	v.w.Header().Set("Location", to)
	v.w.WriteHeader(http.StatusSeeOther)
	return nil
}

func (v *visit) done(to, notice string) error {
	v.setCookie(noticeCookie, base64.RawURLEncoding.EncodeToString([]byte(notice)), 60)
	return v.redirect(to)
}

func (v *visit) again(err error, show func(*visit) error) error {
	status, text := explain(err)
	if status == http.StatusInternalServerError {
		return err
	}
	v.status, v.Problem = status, text
	return show(v)
}

func (v *visit) Typed(name, stored string) string {
	if v.Problem != "" && v.PostForm.Has(name) {
		return v.PostForm.Get(name)
	}
	return stored
}

func (v *visit) Actor() string { return v.Session.Actor() }

func (v *visit) isAPI() bool { return strings.HasPrefix(v.URL.Path, "/api/") }

func explain(err error) (int, string) {
	if r, ok := errors.AsType[*refusal](err); ok {
		return r.status, r.text
	}
	if i, ok := errors.AsType[*settings.Invalid](err); ok {
		return http.StatusBadRequest, i.Text
	}
	if c, ok := errors.AsType[*settings.Conflict](err); ok {
		return http.StatusConflict, c.Text
	}
	if r, ok := errors.AsType[*accounts.Refused](err); ok {
		return http.StatusUnauthorized, r.Text
	}
	if d, ok := errors.AsType[*access.Denied](err); ok {
		return http.StatusConflict, d.Error()
	}
	if r, ok := errors.AsType[*slackapi.Refused](err); ok {
		return http.StatusConflict, r.Reason
	}
	if errors.Is(err, db.ErrNotFound) {
		return http.StatusNotFound, "This does not exist, or not any more."
	}
	if s, ok := errors.AsType[*slacktransport.Error](err); ok {
		return http.StatusBadGateway, "Slack answers with an error (" + s.Code + "). Try again later."
	}
	return http.StatusInternalServerError, "Something went wrong on the server. Its log says what."
}

func (v *visit) fail(err error) {
	if errors.Is(err, errAnswered) {
		return
	}
	status, text := explain(err)
	if status >= http.StatusInternalServerError && !errors.Is(v.Context().Err(), context.Canceled) {
		v.Log.Error("request failed", "method", v.Method, "path", v.URL.Path, "status", status, "error", err)
	}
	v.status, v.Problem = status, ""
	if v.isAPI() {
		v.json(map[string]string{"error": text})
		return
	}
	if err := v.show("message", page{Title: http.StatusText(status), Data: text}); err != nil {
		v.Log.Error("error page failed", "path", v.URL.Path, "error", err)
		http.Error(v.w, text, status)
	}
}

func (v *visit) json(body any) error {
	raw, err := json.Marshal(body)
	if err != nil {
		return err
	}
	return v.write("application/json", raw)
}

func (v *visit) write(kind string, body []byte) error {
	v.w.Header().Set("Content-Type", kind)
	v.w.Header().Set("Content-Length", strconv.Itoa(len(body)))
	if v.status != 0 {
		v.w.WriteHeader(v.status)
	}
	v.w.Write(body)
	return nil
}

const (
	sessionCookie = "__Host-lumi_session"
	noticeCookie  = "__Host-lumi_notice"
	attemptCookie = "__Host-lumi_sign_in"
)

func (v *visit) setCookie(name, value string, seconds int) {
	if value == "" {
		seconds = -1
	}
	http.SetCookie(v.w, &http.Cookie{Name: name, Value: value, Path: "/", MaxAge: seconds, Secure: true, HttpOnly: true, SameSite: http.SameSiteLaxMode})
}

func (v *visit) cookie(name string) string {
	c, err := v.Cookie(name)
	if err != nil {
		return ""
	}
	return c.Value
}

func (v *visit) takeNotice() string {
	given := v.cookie(noticeCookie)
	if given == "" {
		return ""
	}
	v.setCookie(noticeCookie, "", 0)
	text, _ := base64.RawURLEncoding.DecodeString(given)
	return string(text)
}
