package ui

import "lumi/internal/accounts"

func (u *UI) addTokens() {
	u.link(administration, admin, "API tokens", "/tokens", "key")
	u.on("GET /tokens", admin, func(v *visit) error { return u.tokens(v, "") })
	u.on("POST /tokens", admin, u.createToken)
	u.on("POST /tokens/{id}/delete", admin, u.deleteToken)
}

type tokensPage struct {
	Tokens []accounts.Token
	Fresh  string
}

func (u *UI) tokens(v *visit, fresh string) error {
	all, err := u.Accounts.Tokens(v.Context())
	if err != nil {
		return err
	}
	return v.show("tokens", page{Title: "API tokens", Sub: "A token has the rights of an administrator on /api/. Use one for each script, so that you can end it alone.", Data: tokensPage{all, fresh}})
}

func (u *UI) createToken(v *visit) error {
	token, err := u.Accounts.NewToken(v.Context(), v.Actor(), v.PostFormValue("name"))
	if err != nil {
		return v.again(err, func(v *visit) error { return u.tokens(v, "") })
	}
	return u.tokens(v, token)
}

func (u *UI) deleteToken(v *visit) error {
	id, err := v.number()
	if err != nil {
		return err
	}
	if err := u.Accounts.DeleteToken(v.Context(), v.Actor(), id); err != nil {
		return err
	}
	return v.done("/tokens", "Token deleted.")
}
