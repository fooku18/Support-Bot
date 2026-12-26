package llm

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
)

type Connection struct {
	URL, Auth, Key string
}

type Connections struct {
	Anthropic, OpenAI, Vertex      Connection
	Credentials, Project, Location string
}

const silence = 5 * time.Minute

func Open(raw, fallback string, c Connections, client *http.Client, report Report) (*Catalog, error) {
	models, err := parse(raw)
	if err != nil {
		return nil, err
	}
	direct := *client
	direct.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	providers := map[string]Provider{}
	for _, m := range models {
		if providers[m.Route] == nil {
			p, err := c.provider(m.Route, &direct)
			if err != nil {
				return nil, fmt.Errorf("MODEL_CATALOG entry %q uses the route %q: %w", m.Key, m.Route, err)
			}
			if p != nil {
				providers[m.Route] = p
			}
		}
	}
	return NewCatalog(raw, fallback, providers, report)
}

func (c Connections) Gateway(route string) (origin, key string) {
	at := c.Vertex
	switch route {
	case routeAnthropic:
		at = c.Anthropic
	case routeOpenAI:
		at = c.OpenAI
	}
	u, err := url.Parse(at.URL)
	if at.URL == "" || err != nil {
		return "", ""
	}
	return u.Scheme + "://" + u.Host, at.Key
}

func (c Connections) Regional() bool {
	location := c.Location
	if in := fullPublishers.FindStringSubmatch(strings.TrimRight(c.Vertex.URL, "/")); in != nil {
		location = in[2]
	}
	return location != "" && location != "global"
}

func (c Connections) provider(route string, client *http.Client) (Provider, error) {
	at := endpoint{http: client, silence: silence}
	var err error
	switch route {
	case routeAnthropic:
		if at.base, err = hostBase("NATIVE_ANTHROPIC_BASE_URL", c.Anthropic.URL, "https://api.anthropic.com"); err != nil {
			return nil, err
		}
		at.sign, err = signer("NATIVE_ANTHROPIC", cmp.Or(c.Anthropic.Auth, "x-api-key"), c.Anthropic.Key, "x-api-key", "bearer")
		return &anthropic{endpoint: at}, err
	case routeOpenAI:
		if at.base, err = hostBase("NATIVE_OPENAI_BASE_URL", c.OpenAI.URL, "https://api.openai.com"); err != nil {
			return nil, err
		}
		at.sign, err = signer("NATIVE_OPENAI", "bearer", c.OpenAI.Key, "bearer")
		return &openAI{at}, err
	case routeVertexClaude, routeVertexGemini:
		if at.base, err = c.publishers(); err != nil {
			return nil, err
		}
		if at.sign, err = c.vertexSigner(client); err != nil {
			return nil, err
		}
		if route == routeVertexGemini {
			return &gemini{at}, nil
		}
		return &anthropic{endpoint: at, vertex: true}, nil
	}
	return nil, nil
}

func signer(prefix, mode, key string, allowed ...string) (func(context.Context, http.Header) error, error) {
	if key == "" {
		return nil, fmt.Errorf("%s_API_KEY is not set (or %s_API_KEY_FILE with the path of a file that holds it)", prefix, prefix)
	}
	known := false
	for _, a := range allowed {
		known = known || a == mode
	}
	if !known {
		return nil, fmt.Errorf("%s_AUTH_MODE is %q; use %s", prefix, mode, strings.Join(allowed, " or "))
	}
	return func(_ context.Context, h http.Header) error {
		if mode == "bearer" {
			h.Set("Authorization", "Bearer "+key)
		} else {
			h.Set(mode, key)
		}
		return nil
	}, nil
}

func (c Connections) vertexSigner(client *http.Client) (func(context.Context, http.Header) error, error) {
	switch {
	case c.Vertex.URL != "" && c.Credentials != "":
		return nil, errors.New("NATIVE_VERTEX_CREDENTIALS and NATIVE_VERTEX_BASE_URL exclude each other: a gateway gets NATIVE_VERTEX_API_KEY")
	case c.Vertex.URL != "":
		return signer("NATIVE_VERTEX", cmp.Or(c.Vertex.Auth, "bearer"), c.Vertex.Key, "bearer", "x-api-key", "x-goog-api-key")
	case c.Vertex.Key != "":
		return nil, errors.New("NATIVE_VERTEX_API_KEY is the key of a gateway and needs NATIVE_VERTEX_BASE_URL; without a gateway set NATIVE_VERTEX_CREDENTIALS")
	case c.Credentials == "":
		return nil, errors.New("NATIVE_VERTEX_CREDENTIALS is not set (or NATIVE_VERTEX_CREDENTIALS_FILE with the path of the service account's JSON key)")
	}
	account, err := newServiceAccount(c.Credentials, client)
	if err != nil {
		return nil, err
	}
	return account.sign, nil
}

func gateway(name, raw string) (string, error) {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || strings.Contains(u.Path, "..") {
		return "", fmt.Errorf("%s must be an https:// address without user, query or fragment", name)
	}
	return strings.TrimRight(raw, "/"), nil
}

func hostBase(name, raw, standard string) (string, error) {
	base, err := gateway(name, cmp.Or(raw, standard))
	return strings.TrimSuffix(base, "/v1") + "/v1", err
}

var (
	projectPattern  = regexp.MustCompile(`^(?:[a-z][a-z0-9-]{4,28}[a-z0-9]|[0-9]{6,24})$`)
	locationPattern = regexp.MustCompile(`^(?:global|us|eu|[a-z]+(?:-[a-z0-9]+)*[0-9])$`)
	fullPublishers  = regexp.MustCompile(`/v1(?:beta1)?/projects/([^/]+)/locations/([^/]+)/publishers$`)
	partOfResource  = regexp.MustCompile(`/(?:projects|locations|publishers)(?:/|$)`)
	apiVersion      = regexp.MustCompile(`/v1(?:beta1)?$`)
)

func (c Connections) publishers() (string, error) {
	base := ""
	if c.Vertex.URL != "" {
		var err error
		if base, err = gateway("NATIVE_VERTEX_BASE_URL", c.Vertex.URL); err != nil {
			return "", err
		}
		if in := fullPublishers.FindStringSubmatch(base); in != nil {
			if (c.Project != "" && c.Project != in[1]) || (c.Location != "" && c.Location != in[2]) {
				return "", errors.New("NATIVE_VERTEX_BASE_URL names another project or location than NATIVE_VERTEX_PROJECT and NATIVE_VERTEX_LOCATION; leave those two unset")
			}
			return base, nil
		}
		if root, ok := strings.CutSuffix(base, "/publishers"); ok && !partOfResource.MatchString(root) {
			if c.Project != "" || c.Location != "" {
				return "", errors.New("NATIVE_VERTEX_BASE_URL ends in /publishers, so the gateway sets project and location; leave NATIVE_VERTEX_PROJECT and NATIVE_VERTEX_LOCATION unset")
			}
			return base, nil
		}
		if partOfResource.MatchString(base) {
			return "", errors.New("NATIVE_VERTEX_BASE_URL holds only a part of a publisher path; use the address in front of /v1/projects, or the whole path up to /publishers")
		}
	}
	if !projectPattern.MatchString(c.Project) {
		return "", errors.New("NATIVE_VERTEX_PROJECT is not set or no valid project ID")
	}
	if !locationPattern.MatchString(c.Location) {
		return "", errors.New("NATIVE_VERTEX_LOCATION is not set or no valid location such as global, eu or europe-west1")
	}
	if base == "" {
		switch c.Location {
		case "global":
			base = "https://aiplatform.googleapis.com"
		case "us", "eu":
			base = "https://aiplatform." + c.Location + ".rep.googleapis.com"
		default:
			base = "https://" + c.Location + "-aiplatform.googleapis.com"
		}
	}
	if !apiVersion.MatchString(base) {
		base += "/v1"
	}
	return base + "/projects/" + c.Project + "/locations/" + c.Location + "/publishers", nil
}
