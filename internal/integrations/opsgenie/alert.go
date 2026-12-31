package opsgenie

import (
	"cmp"
	"context"
	"errors"
	"net/url"
	"regexp"
	"strconv"
	"strings"

	"lumi/internal/rest"
	"lumi/internal/tool"
)

const alertNote = "Only the human response to the alert. What fired, why and its history are in Datadog. Logins are Opsgenie users: name them, never @-mention or page them."

var (
	tinyID   = regexp.MustCompile(`^[0-9]{1,10}$`)
	longID   = regexp.MustCompile(`^[0-9a-f-]{36}(-[0-9]{13})?$`)
	alias    = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$`)
	linkHost = regexp.MustCompile(`^([a-z0-9-]{1,63}\.)?app(\.eu)?\.opsgenie\.com$`)
	linkPath = regexp.MustCompile(`^/alert/detail/([^/]+)(/|$)`)
	postLink = regexp.MustCompile(`^https://opsg\.in/a/i/[a-z0-9-]{1,63}/([0-9a-f-]{36}-[0-9]{13})$`)
)

func reference(given string) (id, kind string, err error) {
	given = strings.TrimSpace(given)
	if found := postLink.FindStringSubmatch(given); found != nil {
		given = found[1]
	}
	link := strings.Contains(given, "://")
	if link {
		u, err := url.Parse(given)
		if err != nil || u.Scheme != "https" || u.User != nil || !linkHost.MatchString(u.Host) || !linkPath.MatchString(u.Path) {
			given = ""
		} else {
			given = linkPath.FindStringSubmatch(u.Path)[1]
		}
	}
	switch {
	case tinyID.MatchString(given):
		return given, "tiny", nil
	case longID.MatchString(given):
		return given, "id", nil
	case link:
		return "", "", errors.New("alert must be an Opsgenie alert link (https://<account>.app.opsgenie.com/alert/detail/<id> or https://opsg.in/a/i/<account>/<id>); if the link looks different, pass the alert's number instead, digits only")
	case alias.MatchString(given):
		return given, "alias", nil
	}
	return "", "", errors.New("alert must be an Opsgenie alert link, a tiny ID, an alert ID or a Datadog alert alias")
}

type entry struct {
	Time  string `json:"time"`
	Type  string `json:"type"`
	Text  string `json:"text"`
	Owner string `json:"owner,omitempty"`
}

func (c client) status(ctx context.Context, given string) (tool.Result, error) {
	id, kind, err := reference(given)
	if err != nil {
		return tool.Result{}, err
	}
	if kind == "alias" {
		found, err := read[[]struct{ ID string }](ctx, c, "/v2/alerts", url.Values{"query": {`alias:"` + id + `"`}, "limit": {"1"}})
		if err != nil {
			return tool.Result{}, err
		}
		if len(found) == 0 {
			return tool.JSON(map[string]any{"alert": given, "found": false, "note": "No Opsgenie alert has this alias. Check the alert link or tiny ID in the alert channel."})
		}
		id, kind = found[0].ID, "id"
	}
	by := url.Values{"identifierType": {kind}}
	alert, err := read[struct {
		TinyID, Status, OwnerTeamID, CreatedAt, UpdatedAt string
		Acknowledged, Snoozed                             *bool
		Responders                                        []struct{ Type, ID string }
	}](ctx, c, rest.Path("/v2/alerts/%s", id), by)
	if err != nil {
		return tool.Result{}, err
	}
	by.Set("limit", strconv.Itoa(lastEntries))
	by.Set("order", "desc")
	logs, err := read[[]logged](ctx, c, rest.Path("/v2/alerts/%s/logs", id), by)
	if err != nil {
		return tool.Result{}, err
	}
	teams, err := read[[]team](ctx, c, "/v2/teams", nil)
	if err != nil {
		return tool.Result{}, err
	}
	all := account{teams: teams}
	responders, log := []string{}, []entry{}
	for _, r := range alert.Responders {
		if t := all.team(r.ID); r.Type == "team" && t != nil {
			responders = append(responders, "team "+short(t.Name, longestName))
		} else {
			responders = append(responders, r.Type)
		}
	}
	for _, l := range logs {
		if !aboutDetails.MatchString(l.Log) {
			log = append(log, entry{l.CreatedAt, l.Type, l.words(), short(l.Owner, longestName)})
		}
	}
	var owner *string
	if t := all.team(alert.OwnerTeamID); t != nil {
		owner = &t.Name
	}
	return tool.JSON(struct {
		Alert        string   `json:"alert"`
		Status       string   `json:"status"`
		Acknowledged *bool    `json:"acknowledged"`
		Snoozed      *bool    `json:"snoozed"`
		OwnerTeam    *string  `json:"ownerTeam"`
		Responders   []string `json:"responders"`
		CreatedAt    string   `json:"createdAt"`
		UpdatedAt    string   `json:"updatedAt"`
		Log          []entry  `json:"log"`
		Note         string   `json:"note"`
	}{cmp.Or(alert.TinyID, given), alert.Status, alert.Acknowledged, alert.Snoozed, owner, responders, alert.CreatedAt, alert.UpdatedAt, log, alertNote})
}

type logged struct{ Log, Type, Owner, CreatedAt string }

var (
	aboutDetails = regexp.MustCompile(`(?i)added to details|removed from details`)
	delivery     = regexp.MustCompile(`(?i)\b(sent|received)\s+(push|email|sms|voice|mobile)\s+notification`)
	viewed       = regexp.MustCompile(`(?i)^\s*viewed\b`)
	noteStart    = regexp.MustCompile(`(?i)[\s,.;:]*(?:\b(?:with|added)\s+)?\b(?:notes?|comment(?:ed|s)?)\b`)
)

func (l logged) words() string {
	const note = "note or comment added"
	switch strings.ToLower(l.Type) {
	case "alertrecipient":
		if d := delivery.FindStringSubmatch(l.Log); d != nil {
			return strings.ToLower(d[1] + " " + d[2] + " notification")
		}
		if viewed.MatchString(l.Log) {
			return "viewed"
		}
		return "recipient event"
	case "comment", "note":
		return note
	}
	at := noteStart.FindStringIndex(l.Log)
	switch {
	case at == nil:
		return short(l.Log, longestLog)
	case at[0] == 0:
		return note
	}
	return short(l.Log[:at[0]], longestLog) + " (note omitted)"
}
