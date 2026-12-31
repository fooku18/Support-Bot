package app

import (
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strconv"
	"strings"

	"lumi/internal/bot"
	"lumi/internal/coding"
	"lumi/internal/db"
	"lumi/internal/llm"
	"lumi/internal/netguard"
	"lumi/internal/pagereader"
	"lumi/internal/redact"
	"lumi/internal/secretbox"
	"lumi/internal/settings/legacy"
)

type Config struct {
	DatabaseURL   string
	EncryptionKey string
	SlackAppToken string
	Models        string
	DefaultModel  string
	Connections   llm.Connections
	ReplyModel    string
	Ladder        string
	ReaderModel   string
	ReaderURL     string
	ReaderKey     string
	Listen        string
	Pages         Pages
	Sandboxes     Sandboxes
	Internal      string
	Old           legacy.Source
	refused       netguard.Destinations
}

type variable struct {
	name     string
	into     *string
	fallback string
	required bool
	secret   bool
}

func (c *Config) variables() []variable {
	return slices.Concat([]variable{
		{name: "DATABASE_URL", into: &c.DatabaseURL, required: true, secret: true},
		{name: "ENCRYPTION_KEY", into: &c.EncryptionKey, required: true, secret: true},
		{name: "SLACK_APP_TOKEN", into: &c.SlackAppToken, secret: true},
	}, c.modelVariables(), []variable{
		{name: "REANSWER_LADDER", into: &c.Ladder},
		{name: "PAGE_READER_MODEL", into: &c.ReaderModel},
		{name: "PAGE_READER_BASE_URL", into: &c.ReaderURL, fallback: pagereader.DefaultBase},
		{name: "PAGE_READER_API_KEY", into: &c.ReaderKey, secret: true},
		{name: "LISTEN", into: &c.Listen, fallback: ":8080"},
		{name: "REFUSED_DESTINATIONS", into: &c.Internal},
		{name: "SANDBOX_IMAGE", into: &c.Sandboxes.Image},
		{name: "SANDBOX_POD_TEMPLATE", into: &c.Sandboxes.PodTemplate},
		{name: "SANDBOX_NETWORK", into: &c.Sandboxes.Network},
		{name: "SANDBOX_PROXY", into: &c.Sandboxes.Proxy},
		{name: "SANDBOX_MAX", into: &c.Sandboxes.Most, fallback: strconv.Itoa(coding.DefaultMost)},
		{name: "DOCKER_HOST", into: &c.Sandboxes.DockerHost},
		{name: "ADMIN_PUBLIC_URL", into: &c.Pages.URL},
		{name: "ADMIN_OIDC_ISSUER", into: &c.Pages.Issuer},
		{name: "ADMIN_OIDC_CLIENT_ID", into: &c.Pages.ClientID},
		{name: "ADMIN_OIDC_CLIENT_SECRET", into: &c.Pages.ClientSecret, secret: true},
		{name: "ADMIN_OIDC_EMAIL_DOMAINS", into: &c.Pages.Domains},
		{name: "ADMIN_PASSWORD_LOGIN", into: &c.Pages.PasswordLogin, fallback: "true"},
		{name: "SLACK_CLIENT_ID", into: &c.Pages.SlackID},
		{name: "SLACK_CLIENT_SECRET", into: &c.Pages.SlackSecret, secret: true},
		{name: "ADMIN_DATABASE_URL", into: &c.Old.DatabaseURL, secret: true},
		{name: "ADMIN_DB", into: &c.Old.File},
		{name: "ADMIN_STORE_KEY", into: &c.Old.Key, secret: true},
	})
}

func (c *Config) modelVariables() []variable {
	return []variable{
		{name: "MODEL_CATALOG", into: &c.Models, required: true},
		{name: "MODEL_DEFAULT_KEY", into: &c.DefaultModel, required: true},
		{name: "NATIVE_ANTHROPIC_BASE_URL", into: &c.Connections.Anthropic.URL},
		{name: "NATIVE_ANTHROPIC_AUTH_MODE", into: &c.Connections.Anthropic.Auth},
		{name: "NATIVE_ANTHROPIC_API_KEY", into: &c.Connections.Anthropic.Key, secret: true},
		{name: "NATIVE_OPENAI_BASE_URL", into: &c.Connections.OpenAI.URL},
		{name: "NATIVE_OPENAI_API_KEY", into: &c.Connections.OpenAI.Key, secret: true},
		{name: "NATIVE_VERTEX_BASE_URL", into: &c.Connections.Vertex.URL},
		{name: "NATIVE_VERTEX_AUTH_MODE", into: &c.Connections.Vertex.Auth},
		{name: "NATIVE_VERTEX_API_KEY", into: &c.Connections.Vertex.Key, secret: true},
		{name: "NATIVE_VERTEX_CREDENTIALS", into: &c.Connections.Credentials, secret: true},
		{name: "NATIVE_VERTEX_PROJECT", into: &c.Connections.Project},
		{name: "NATIVE_VERTEX_LOCATION", into: &c.Connections.Location},
		{name: "THREAD_REPLY_MODEL", into: &c.ReplyModel},
	}
}

func read(variables []variable, env func(string) string, readFile func(string) ([]byte, error)) (problems []error) {
	for _, v := range variables {
		value := strings.TrimSpace(env(v.name))
		if path := env(v.name + "_FILE"); path != "" {
			raw, err := readFile(path)
			if err != nil {
				problems = append(problems, fmt.Errorf("%s_FILE: the file cannot be read", v.name))
				continue
			}
			value = strings.TrimSpace(string(raw))
		}
		if value == "" {
			value = v.fallback
		}
		if value == "" && v.required {
			problems = append(problems, fmt.Errorf("%s is not set (or %s_FILE with the path of a file that holds it)", v.name, v.name))
		}
		*v.into = value
	}
	if proxy := env("HTTPS_PROXY"); proxy != "" && !names(proxy) && (strings.Contains(proxy, "://") || !names("http://"+proxy)) {
		problems = append(problems, errors.New("HTTPS_PROXY must be an address such as http://proxy.example.com:3128"))
	}
	return problems
}

func readConfig(env func(string) string, readFile func(string) ([]byte, error)) (Config, error) {
	var c Config
	problems := read(c.variables(), env, readFile)
	if (c.ReaderModel == "") != (c.ReaderKey == "") {
		problems = append(problems, errors.New("PAGE_READER_MODEL and PAGE_READER_API_KEY belong together: set both, or neither"))
	}
	if !strings.HasPrefix(c.ReaderURL, "https://") || !names(c.ReaderURL) {
		problems = append(problems, errors.New("PAGE_READER_BASE_URL must be an https address"))
	}
	problems = append(problems, c.Pages.problems()...)
	refused, err := netguard.ParseDestinations(c.Internal)
	if err != nil {
		problems = append(problems, fmt.Errorf("REFUSED_DESTINATIONS: %w", err))
	}
	c.refused = refused
	if err := c.Sandboxes.read(); err != nil {
		problems = append(problems, err)
	}
	return c, errors.Join(problems...)
}

func names(address string) bool {
	at, err := url.Parse(address)
	return err == nil && at.Hostname() != ""
}

func (c Config) Outside() *http.Client {
	return &http.Client{Transport: netguard.Outside(c.refused).Transport()}
}

func FromEnvironment() (Config, error) {
	c, err := readConfig(os.Getenv, os.ReadFile)
	c.holdSecrets()
	return c, errors.Join(err, c.check())
}

func modelsFromEnvironment() (Config, error) {
	var c Config
	problems := read(c.modelVariables(), os.Getenv, os.ReadFile)
	c.holdSecrets()
	return c, errors.Join(problems...)
}

func (c Config) check() error {
	var problems []error
	if c.DatabaseURL != "" {
		problems = append(problems, db.CheckURL(c.DatabaseURL))
	}
	if c.EncryptionKey != "" {
		if _, err := secretbox.New(c.EncryptionKey); err != nil {
			problems = append(problems, fmt.Errorf("ENCRYPTION_KEY: %w", err))
		}
	}
	if c.Models != "" && c.DefaultModel != "" {
		models, err := llm.Open(c.Models, c.DefaultModel, c.Connections, http.DefaultClient, nil)
		problems = append(problems, err)
		if err == nil {
			_, reply := decider(c.ReplyModel, models)
			_, ladder := bot.ParseLadder(c.Ladder, models)
			problems = append(problems, reply, ladder)
		}
	}
	_, port, err := net.SplitHostPort(c.Listen)
	if _, invalid := strconv.ParseUint(port, 10, 16); err != nil || invalid != nil {
		problems = append(problems, errors.New("LISTEN must be an address such as :8080 or 127.0.0.1:8080"))
	}
	if c.SlackAppToken != "" && !strings.HasPrefix(c.SlackAppToken, "xapp-") {
		problems = append(problems, errors.New("SLACK_APP_TOKEN must be the app-level token, which begins with xapp-"))
	}
	return errors.Join(problems...)
}

func (c *Config) holdSecrets() {
	for _, v := range c.variables() {
		if v.secret {
			redact.Hold(*v.into)
		}
	}
	for _, database := range []string{c.DatabaseURL, c.Old.DatabaseURL} {
		if address, err := url.Parse(database); err == nil && address.User != nil {
			password, _ := address.User.Password()
			redact.Hold(password)
		}
	}
}
