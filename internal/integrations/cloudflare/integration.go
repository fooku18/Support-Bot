package cloudflare

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"

	"lumi/internal/rest"
	"lumi/internal/settings"
	"lumi/internal/tool"
)

const mostNamed = 200

var fields = []settings.Field{
	{Name: "accountId", Label: "Account ID", Must: "a Cloudflare account ID (32 hex characters)", Like: `^[0-9a-f]{32}$`, Lower: true, Optional: true},
	{Name: "zones", Label: "Zones", Must: "names of zones such as example.com", Like: `^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$`, Lower: true, List: true, Optional: true},
	{Name: "token", Label: "Token", Secret: true},
}

func Integration(web *http.Client) tool.Integration {
	var kept tool.Kept[*service]
	of := func(c settings.Connection, credential settings.Credential) (*service, error) {
		s := &service{api: &rest.Client{
			HTTP:    web,
			Service: "Cloudflare",
			Base:    "https://api.cloudflare.com/client/v4",
			Auth:    http.Header{"Authorization": {"Bearer " + credential["token"]}},
		}}
		if err := c.Read(&s.options); err != nil {
			return nil, err
		}
		return kept.For(c, func() *service { return s }), nil
	}
	return tool.Integration{
		Kind: settings.Kind{Name: "cloudflare", Title: "Cloudflare", About: "Reads traffic, cache and firewall analytics and zone settings such as DNS records.", Ask: "How did traffic change for this zone?", Fields: fields, Check: check},
		Tools: func(_ context.Context, c settings.Connection, credential settings.Credential) ([]tool.Tool, error) {
			s, err := of(c, credential)
			if err != nil {
				return nil, err
			}
			return []tool.Tool{graphql(s), get(s)}, nil
		},
		Probe: func(ctx context.Context, c settings.Connection, credential settings.Credential) error {
			s, err := of(c, credential)
			if err != nil {
				return err
			}
			return s.probe(ctx)
		},
	}
}

func check(given map[string]any, _ settings.Credential) error {
	if names, _ := given["zones"].([]string); len(names) > mostNamed {
		return fmt.Errorf("at most %d zones can be named; without a name the bot reads all that the token sees", mostNamed)
	}
	return nil
}

func (s *service) probe(ctx context.Context) error {
	zones, err := s.refresh(ctx)
	if err != nil {
		return refusal(err)
	}
	if s.AccountID != "" {
		_, err := s.fetch(ctx, "/accounts/"+s.AccountID, nil)
		if status := rest.Status(err); status == http.StatusForbidden || status == http.StatusNotFound {
			return tool.Refused("The token does not see the account %s. Correct the account ID, or give the token Account Settings: Read. %s", s.AccountID, said(err))
		}
		if err != nil {
			return refusal(err)
		}
	}
	var missing []string
	for _, name := range s.Zones {
		if _, ok := zones.named(name); !ok {
			missing = append(missing, name)
		}
	}
	if len(missing) > 0 {
		return tool.Refused("The token does not see %s. Correct the zones, or add them to the token's zone resources.", listed(missing, 5))
	}
	if len(zones) == 0 {
		return tool.Refused("The token sees no zone. Add zone resources to it, and Zone: Read.")
	}
	return nil
}

func listed(names []string, most int) string {
	if more := len(names) - most; more > 0 {
		return fmt.Sprintf("%s and %d more", strings.Join(names[:most], ", "), more)
	}
	return strings.Join(names, ", ")
}

func refusal(err error) error {
	switch rest.Status(err) {
	case http.StatusBadRequest, http.StatusUnauthorized, http.StatusForbidden:
		return tool.Refused("Cloudflare does not accept the token. Create a new one with the read permissions and enter it here. %s", said(err))
	}
	return err
}

func said(err error) string {
	if e, ok := errors.AsType[*rest.Error](err); ok && e.Says != "" {
		return "Cloudflare says: " + e.Says
	}
	return ""
}
