package settings

import (
	"reflect"
	"regexp"
	"slices"
	"strings"
)

type Field struct {
	Name     string
	Label    string
	Must     string
	Hint     string
	Like     string
	Lower    bool
	List     bool
	Secret   bool
	Optional bool
	Fixed    bool
	Renews   bool
}

type Kind struct {
	Name   string
	Title  string
	About  string
	Ask    string
	Fields []Field
	Check  func(settings map[string]any, credential Credential) error
}

type Credential map[string]string

func (f Field) wrong() error {
	if f.Secret && f.Must == "" {
		return invalid("%s must be a token of 8 to 4096 characters without spaces.", f.Label)
	}
	return invalid("%s must be %s.", f.Label, f.Must)
}

func (f Field) fits(value string) bool {
	return f.Like == "" || regexp.MustCompile(f.Like).MatchString(value)
}

func (f Field) clean(given any) (any, error) {
	list, err := f.words(given)
	if err != nil {
		return nil, err
	}
	if len(list) == 0 {
		if f.Optional {
			return nil, nil
		}
		return nil, f.wrong()
	}
	for _, word := range list {
		if !f.fits(word) || control.MatchString(word) {
			return nil, f.wrong()
		}
	}
	if f.List {
		slices.Sort(list)
		return slices.Compact(list), nil
	}
	return list[0], nil
}

func (f Field) words(given any) ([]string, error) {
	var list []string
	switch v := given.(type) {
	case nil:
	case string:
		list = []string{v}
		if f.List {
			list = strings.FieldsFunc(v, func(r rune) bool { return strings.ContainsRune(", \t\r\n", r) })
		}
	case []string:
		list = slices.Clone(v)
	case []any:
		for _, e := range v {
			text, ok := e.(string)
			if !ok {
				return nil, f.wrong()
			}
			list = append(list, text)
		}
	default:
		return nil, f.wrong()
	}
	if !f.List && len(list) > 1 {
		return nil, f.wrong()
	}
	for i := range list {
		list[i] = strings.TrimSpace(list[i])
		if f.Lower {
			list[i] = strings.ToLower(list[i])
		}
	}
	return slices.DeleteFunc(list, func(s string) bool { return s == "" }), nil
}

func (k Kind) field(name string, secret bool) bool {
	return slices.ContainsFunc(k.Fields, func(f Field) bool { return f.Name == name && f.Secret == secret })
}

func (k Kind) merge(stored map[string]any, held Credential, e Edit, fresh bool) (map[string]any, Credential, error) {
	settings, credential := stored, held
	var err error
	if fresh || len(e.Settings) > 0 {
		if settings, err = k.mergeSettings(stored, e.Settings); err != nil {
			return nil, nil, err
		}
	}
	if !fresh {
		if err := k.moved(stored, settings, held, e.Credential); err != nil {
			return nil, nil, err
		}
	}
	if fresh || len(e.Settings) > 0 || len(e.Credential) > 0 {
		if credential, err = k.mergeCredential(held, e.Credential); err != nil {
			return nil, nil, err
		}
		if k.Check != nil {
			if err := k.Check(settings, credential); err != nil {
				return nil, nil, invalid("%s", err)
			}
		}
	}
	return settings, credential, nil
}

func (k Kind) moved(was, now map[string]any, held, given Credential) error {
	for _, f := range k.Fields {
		if reflect.DeepEqual(was[f.Name], now[f.Name]) {
			continue
		}
		if f.Fixed {
			return invalid("%s stays as it was added. Add a new connection to change it.", f.Label)
		}
		for _, secret := range k.Fields {
			if f.Renews && held[secret.Name] != "" && strings.TrimSpace(given[secret.Name]) == "" {
				return invalid("Enter %s again: %s changed, and a stored one is never sent to another place.", secret.Label, f.Label)
			}
		}
	}
	return nil
}

func (k Kind) Fit(given map[string]any, held Credential) (map[string]any, Credential, error) {
	settings, err := k.mergeSettings(nil, given)
	if err != nil {
		return nil, nil, err
	}
	credential, err := k.mergeCredential(nil, held)
	if err != nil || len(credential) == 0 {
		return settings, nil, nil
	}
	if k.Check != nil {
		if err := k.Check(settings, credential); err != nil {
			return nil, nil, invalid("%s", err)
		}
	}
	return settings, credential, nil
}

func (k Kind) mergeSettings(was, given map[string]any) (map[string]any, error) {
	for name := range given {
		if !k.field(name, false) {
			return nil, invalid("A %s connection has no setting %q.", k.Title, name)
		}
	}
	out := map[string]any{}
	for _, f := range k.Fields {
		if f.Secret {
			continue
		}
		value, ok := given[f.Name]
		if !ok {
			value = was[f.Name]
		}
		clean, err := f.clean(value)
		if err != nil {
			return nil, err
		}
		if clean != nil {
			out[f.Name] = clean
		}
	}
	return out, nil
}

func (k Kind) mergeCredential(was, given Credential) (Credential, error) {
	for name := range given {
		if !k.field(name, true) {
			return nil, invalid("A %s connection takes no credential %q.", k.Title, name)
		}
	}
	out := Credential{}
	for _, f := range k.Fields {
		if !f.Secret {
			continue
		}
		value := strings.TrimSpace(given[f.Name])
		if value != "" && (len(value) < 8 || len(value) > 4096 || len(strings.Fields(value)) > 1 || control.MatchString(value) || !f.fits(value)) {
			return nil, f.wrong()
		}
		if value == "" {
			value = was[f.Name]
		}
		if value != "" {
			out[f.Name] = value
		} else if !f.Optional {
			return nil, invalid("%s is missing.", f.Label)
		}
	}
	return out, nil
}

func (k Kind) Missing(c Credential) string {
	for _, f := range k.Fields {
		if f.Secret && !f.Optional && c[f.Name] == "" {
			return f.Label
		}
	}
	return ""
}
