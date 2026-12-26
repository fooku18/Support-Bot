package opsgenie

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"time"

	"lumi/internal/rest"
	"lumi/internal/schema"
	"lumi/internal/settings"
	"lumi/internal/tool"
)

const (
	daysAhead   = 90
	lastEntries = 10
	longestName = 200
	longestLog  = 300
)

type client struct{ *rest.Client }

func Integration(web *http.Client) tool.Integration {
	open := func(credential settings.Credential) client {
		return client{&rest.Client{HTTP: web, Service: "Opsgenie", Base: "https://api.opsgenie.com", Auth: http.Header{"Authorization": {"GenieKey " + credential["token"]}}}}
	}
	return tool.Integration{
		Kind: settings.Kind{Name: "opsgenie", Title: "Opsgenie", About: "Reads who is on call, how alerts are routed and escalated, and who responded to an alert.", Ask: "Who is on call for this service?",
			Fields: []settings.Field{{Name: "token", Label: "API key", Secret: true}}},
		Tools: func(_ context.Context, _ settings.Connection, credential settings.Credential) ([]tool.Tool, error) {
			c := open(credential)
			return []tool.Tool{c.routing(), c.alertStatus()}, nil
		},
		Probe: func(ctx context.Context, _ settings.Connection, credential settings.Credential) error {
			err := open(credential).Get(ctx, "/v2/account", nil, nil)
			switch rest.Status(err) {
			case http.StatusUnauthorized, http.StatusForbidden, http.StatusUnprocessableEntity:
				return tool.Refused("%s", err)
			}
			return err
		},
	}
}

func read[T any](ctx context.Context, c client, path string, query url.Values) (out T, err error) {
	var answer struct{ Data json.RawMessage }
	if err = c.Get(ctx, path, query, &answer); err != nil {
		return out, err
	}
	if answer.Data == nil {
		return out, c.Lacks("data")
	}
	if err = json.Unmarshal(answer.Data, &out); err != nil {
		return out, fmt.Errorf("%s gave an answer that cannot be read: %w", c.Service, err)
	}
	return out, nil
}

func short(text string, longest int) string {
	if r := []rune(text); len(r) > longest {
		return string(r[:longest]) + "…"
	}
	return text
}

const people = "People appear as Opsgenie logins: name them, never @-mention or page them; slack_lookup_user_by_email resolves a login to a Slack user. Read-only, live data: it never acknowledges, closes or pages."

func (c client) routing() tool.Tool {
	return tool.New(tool.Spec{
		Name: "opsgenie_routing",
		Description: fmt.Sprintf("Who is on call in Opsgenie and how an alert reaches them. For a question about a service, start from a Datadog monitor's @opsgenie-… handle: the Datadog tool finds the service's monitors by their service or team tag, and the handle is in the monitor's message. target is that handle, an Opsgenie integration, team or schedule name, or a word from a team description. Returns the team's routing rules in order (criteria, time restriction, escalation), each escalation's steps (delay, condition, recipient), a team recipient's own routing one level deep, the names of the enabled alert policies of each team, and who is on call at at (default now, up to %d days ahead) for every schedule involved. Who is paged depends on the alert's priority and the time, and alert policies can re-route. Several matches give up to five candidates and no answer. ", daysAhead) +
			people,
		Input: schema.Object(
			schema.Need("target", schema.String("A Datadog @opsgenie-… handle, an Opsgenie integration, team or schedule name, or a word from a team description").Between(1, 200)),
			schema.May("at", schema.String(fmt.Sprintf("ISO 8601 time with zone for the on-call answer, from now to %d days ahead", daysAhead)).Between(1, 40)),
		),
	}, func(ctx context.Context, _ tool.Request, in struct{ Target, At string }) (tool.Result, error) {
		at, err := onCallTime(in.At, time.Now())
		if err != nil {
			return tool.Result{}, err
		}
		return c.route(ctx, in.Target, at)
	})
}

func (c client) alertStatus() tool.Tool {
	return tool.New(tool.Spec{
		Name: "opsgenie_alert_status",
		Description: fmt.Sprintf("The human response to one Opsgenie alert: status, acknowledged, snoozed, owner team, responders, created and updated times, and the last %d log entries (who acknowledged, escalated or closed it, and when). alert is an Opsgenie alert link, a tiny ID, an alert ID, or the alias Datadog set on the alert. Only the response: what fired, why and its history are in Datadog. ", lastEntries) +
			people,
		Input: schema.Object(schema.Need("alert", schema.String("Opsgenie alert link, tiny ID, alert ID or the Datadog alert alias").Between(1, 1000))),
	}, func(ctx context.Context, _ tool.Request, in struct{ Alert string }) (tool.Result, error) {
		return c.status(ctx, in.Alert)
	})
}
