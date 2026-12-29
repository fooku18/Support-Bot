package gitlabtool

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"

	"lumi/internal/gitlabapi"
	"lumi/internal/settings"
	"lumi/internal/tool"
)

var Kind = settings.Kind{Name: "gitlab", Title: "GitLab", About: "Reads projects, issues, merge requests, pipelines, job logs and files.", Ask: "Why did this pipeline fail?", Fields: []settings.Field{
	{
		Name:  "host",
		Label: "Host",
		Must:  "a bare hostname served on port 443, such as gitlab.example.com (no scheme, port or path)",
		Like:  `^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$`,
		Lower: true, Renews: true,
	},
	{Name: "token", Label: "Access token", Secret: true},
	{
		Name:     "reviewers",
		Label:    "Reviewers",
		Must:     fmt.Sprintf("up to %d GitLab user names, such as reviewer.one, who are asked to review what the bot publishes", mostReviewers),
		Like:     `^[A-Za-z0-9_][A-Za-z0-9_.-]{0,254}$`,
		List:     true,
		Optional: true,
	},
}, Check: func(given map[string]any, _ settings.Credential) error {
	if names, _ := given["reviewers"].([]string); len(names) > mostReviewers {
		return &settings.Invalid{Text: fmt.Sprintf("A GitLab connection takes at most %d reviewers.", mostReviewers)}
	}
	return nil
}}

const mostReviewers = 5

func Reviewers(c settings.Connection) []string {
	var at struct{ Reviewers []string }
	if c.Read(&at) != nil {
		return nil
	}
	return at.Reviewers
}

func Host(c settings.Connection) (string, error) {
	var at struct{ Host string }
	if err := c.Read(&at); err != nil || at.Host == "" {
		return "", errors.New("the connection has no host")
	}
	return at.Host, nil
}

func client(web *http.Client, c settings.Connection, credential settings.Credential) (*gitlabapi.Client, error) {
	host, err := Host(c)
	if err != nil {
		return nil, err
	}
	return gitlabapi.New(web, host, credential["token"]), nil
}

func Integration(web *http.Client) tool.Integration {
	return tool.Integration{
		Kind: Kind,
		Tools: func(_ context.Context, c settings.Connection, credential settings.Credential) ([]tool.Tool, error) {
			client, err := client(web, c, credential)
			if err != nil {
				return nil, err
			}
			return tools(client), nil
		},
		Probe: func(ctx context.Context, c settings.Connection, credential settings.Credential) error {
			client, err := client(web, c, credential)
			if err != nil {
				return err
			}
			return probe(ctx, client)
		},
	}
}

func probe(ctx context.Context, client *gitlabapi.Client) error {
	_, _, err := gitlabapi.List[gitlabapi.Project](ctx, client, url.Values{"membership": {"true"}, "simple": {"true"}, "per_page": {"1"}}, "projects")
	if no, ok := errors.AsType[*gitlabapi.Error](err); ok {
		switch {
		case no.Status == http.StatusUnauthorized:
			return tool.Refused("GitLab rejected the token (wrong, expired or revoked). Enter a new one.")
		case no.NoScope():
			return tool.Refused("The token lacks the scope read_api. Enter one that has it.")
		case no.Status == http.StatusForbidden:
			return tool.Refused("GitLab refused the token (blocked user or no access to the API).")
		case no.Status < 400 || no.Status == http.StatusNotFound:
			return tool.Refused("The host does not answer like GitLab (HTTP %d). Check its name.", no.Status)
		}
	}
	if strange, ok := errors.AsType[*gitlabapi.Strange](err); ok {
		return tool.Refused("%s did not answer the way GitLab's API does. Check the host.", strange.Host)
	}
	return err
}
