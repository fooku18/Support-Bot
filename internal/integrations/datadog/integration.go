package datadog

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"strings"

	"lumi/internal/mcp"
	"lumi/internal/rest"
	"lumi/internal/settings"
	"lumi/internal/tool"
)

const (
	internalError = -32603
	ownErrorsFrom = -32099
	ownErrorsTo   = -32000
)

var fields = []settings.Field{
	{Name: "site", Label: "Site", Must: "a commercial Datadog site such as datadoghq.eu or us3.datadoghq.com", Like: `^(?:[a-z]{2}[0-9]{1,2}\.)?datadoghq\.(?:com|eu)$`, Lower: true},
	{Name: "toolsets", Label: "Toolsets", Must: `"all" or a comma list of toolset names`, Like: `^[a-z0-9-]{1,64}$`, List: true, Optional: true},
	{Name: "denyTools", Label: "Denied tools", Must: "exact names of Datadog's tools such as search_datadog_rum_events", Like: `^[a-z][a-z0-9_-]{0,79}$`, List: true, Optional: true},
	{Name: "token", Label: "Token", Secret: true},
}

type options struct {
	Site      string
	Toolsets  []string
	DenyTools []string
}

func Integration(web *http.Client) tool.Integration {
	var kept tool.Kept[*service]
	of := func(c settings.Connection, credential settings.Credential) (*service, error) {
		var o options
		if err := c.Read(&o); err != nil {
			return nil, err
		}
		return kept.For(c, func() *service { return connect(web, o, credential["token"]) }), nil
	}
	return tool.Integration{
		Kind: settings.Kind{Name: "datadog", Title: "Datadog", About: "Reads logs, metrics, monitors and other data through Datadog's read-only tools.", Ask: "Which errors appeared in the last hour?", Fields: fields},
		Tools: func(_ context.Context, c settings.Connection, credential settings.Credential) ([]tool.Tool, error) {
			s, err := of(c, credential)
			if err != nil {
				return nil, err
			}
			return []tool.Tool{describe(s), call(s)}, nil
		},
		Probe: func(ctx context.Context, c settings.Connection, credential settings.Credential) error {
			s, err := of(c, credential)
			if err != nil {
				return err
			}
			reads, err := s.refresh(ctx)
			if err != nil {
				return refusal(err)
			}
			if len(reads) == 0 {
				return tool.Refused(`Datadog offers the bot nothing to read. Set the toolsets to "all", or deny fewer tools.`)
			}
			return nil
		},
	}
}

func connect(web *http.Client, o options, token string) *service {
	toolsets := "all"
	if len(o.Toolsets) > 0 {
		toolsets = strings.Join(o.Toolsets, ",")
	}
	return &service{denied: o.DenyTools, mcp: &mcp.Server{
		HTTP:  web,
		Name:  "Datadog",
		URL:   "https://mcp." + o.Site + "/v1/mcp?" + url.Values{"toolsets": {toolsets}}.Encode(),
		Token: func(context.Context) (string, error) { return token, nil },
	}}
}

func refusal(err error) error {
	switch rest.Status(err) {
	case http.StatusUnauthorized:
		return tool.Refused("Datadog does not accept the token: it is wrong, expired or revoked. Create a new one with the scope mcp_read and enter it here.")
	case http.StatusForbidden:
		return tool.Refused("Datadog refuses the token: it lacks the scope mcp_read, or its owner has no access to Datadog.")
	case http.StatusBadRequest:
		return tool.Refused("%v", err)
	}
	no, ok := errors.AsType[*mcp.Error](err)
	trouble := ok && (no.Code == internalError || no.Code >= ownErrorsFrom && no.Code <= ownErrorsTo)
	if ok && !trouble || errors.Is(err, mcp.ErrVersion) {
		return tool.Refused("%v", err)
	}
	return err
}
