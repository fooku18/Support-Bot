package ui

import (
	"net/http"
	"strconv"
	"strings"

	"lumi/internal/accounts"
)

func (u *UI) addAccounts() {
	u.link(administration, admin, "Accounts", "/admins", "accounts")
	u.on("GET /admins", admin, u.accounts)
	u.on("POST /admins", admin, u.addAccount)
	u.on("POST /admins/{id}/role", admin, u.changeRole)
	u.on("POST /admins/{id}/disabled", admin, u.disable)
	u.on("POST /admins/{id}/password", admin, u.setPassword)
}

type accountsPage struct{ Accounts []accounts.Account }

func (u *UI) accounts(v *visit) error {
	all, err := u.Accounts.All(v.Context())
	if err != nil {
		return err
	}
	how := []string{"Members turn channels on and off and change them; administrators change everything."}
	if u.SingleSignOn != nil {
		how = append(how, "Everybody from "+strings.Join(u.SingleSignOn.Domains, ", ")+" who signs in with single sign-on gets a member account.")
	}
	if !u.Passwords {
		how = append(how, "Signing in with a password is turned off.")
	}
	return v.show("accounts", page{Title: "Accounts", Sub: strings.Join(how, " "), Data: accountsPage{all}})
}

var errNoPasswords = &refusal{http.StatusConflict, "Signing in with a password is turned off."}

func (u *UI) addAccount(v *visit) error {
	if !u.Passwords {
		return errNoPasswords
	}
	name := v.PostFormValue("name")
	err := u.Accounts.Add(v.Context(), v.Actor(), name, v.PostFormValue("password"), v.PostFormValue("role") == "admin")
	if err != nil {
		return v.again(err, u.accounts)
	}
	return v.done("/admins", "Account "+name+" added.")
}

func (u *UI) changeRole(v *visit) error {
	id, err := v.number()
	if err != nil {
		return err
	}
	if err := u.Accounts.SetAdmin(v.Context(), v.Session.Account, id, v.PostFormValue("admin") == "true"); err != nil {
		return err
	}
	return v.done("/admins", "Role changed.")
}

func (u *UI) disable(v *visit) error {
	id, err := v.number()
	if err != nil {
		return err
	}
	disabled := v.PostFormValue("disabled") == "true"
	if err := u.Accounts.SetDisabled(v.Context(), v.Session.Account, id, disabled); err != nil {
		return err
	}
	return v.done("/admins", map[bool]string{true: "Account disabled and signed out.", false: "Account enabled."}[disabled])
}

func (u *UI) setPassword(v *visit) error {
	id, err := v.number()
	if err != nil {
		return err
	}
	if !u.Passwords {
		return errNoPasswords
	}
	if err := u.Accounts.SetPassword(v.Context(), v.Session.Account, id, v.PostFormValue("password")); err != nil {
		return v.again(err, u.accounts)
	}
	return v.done("/admins", "New password set. The account is signed out everywhere.")
}

func (v *visit) number() (int64, error) {
	id, err := strconv.ParseInt(v.PathValue("id"), 10, 64)
	if err != nil {
		return 0, errMissing
	}
	return id, nil
}
