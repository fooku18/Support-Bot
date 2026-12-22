package app

import (
	"errors"
	"fmt"
	"net/url"
	"os"
	"strings"

	"lumi/internal/redact"
)

type Config struct {
	DatabaseURL   string
	EncryptionKey string
	SlackAppToken string
	Models        string
	DefaultModel  string
	AnthropicURL  string
	AnthropicKey  string
	Listen        string
}

type variable struct {
	name     string
	into     *string
	fallback string
	required bool
	secret   bool
}

func (c *Config) variables() []variable {
	return []variable{
		{name: "DATABASE_URL", into: &c.DatabaseURL, required: true, secret: true},
		{name: "ENCRYPTION_KEY", into: &c.EncryptionKey, required: true, secret: true},
		{name: "SLACK_APP_TOKEN", into: &c.SlackAppToken, secret: true},
		{name: "MODEL_CATALOG", into: &c.Models, required: true},
		{name: "MODEL_DEFAULT_KEY", into: &c.DefaultModel, required: true},
		{name: "ANTHROPIC_BASE_URL", into: &c.AnthropicURL, fallback: "https://api.anthropic.com"},
		{name: "ANTHROPIC_API_KEY", into: &c.AnthropicKey, secret: true},
		{name: "LISTEN", into: &c.Listen, fallback: ":8080"},
	}
}

func ReadConfig(env func(string) string, readFile func(string) ([]byte, error)) (Config, error) {
	var c Config
	var problems []error
	for _, v := range c.variables() {
		value := env(v.name)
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
	return c, errors.Join(problems...)
}

func FromEnvironment() (Config, error) {
	c, err := ReadConfig(os.Getenv, os.ReadFile)
	c.holdSecrets()
	return c, err
}

func (c *Config) holdSecrets() {
	for _, v := range c.variables() {
		if v.secret {
			redact.Hold(*v.into)
		}
	}
	if address, err := url.Parse(c.DatabaseURL); err == nil && address.User != nil {
		password, _ := address.User.Password()
		redact.Hold(password)
	}
}
