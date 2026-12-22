package app

import (
	"errors"
	"fmt"
	"os"
	"strings"

	"lumi/internal/pagereader"
)

type Config struct {
	DatabaseURL   string
	EncryptionKey string
	SlackAppToken string
	Models        string
	DefaultModel  string
	AnthropicURL  string
	AnthropicKey  string
	ReaderModel   string
	ReaderURL     string
	ReaderKey     string
	Listen        string
}

type variable struct {
	name     string
	into     *string
	fallback string
	required bool
}

func (c *Config) variables() []variable {
	return []variable{
		{name: "DATABASE_URL", into: &c.DatabaseURL, required: true},
		{name: "ENCRYPTION_KEY", into: &c.EncryptionKey, required: true},
		{name: "SLACK_APP_TOKEN", into: &c.SlackAppToken},
		{name: "MODEL_CATALOG", into: &c.Models, required: true},
		{name: "MODEL_DEFAULT_KEY", into: &c.DefaultModel, required: true},
		{name: "ANTHROPIC_BASE_URL", into: &c.AnthropicURL, fallback: "https://api.anthropic.com"},
		{name: "ANTHROPIC_API_KEY", into: &c.AnthropicKey},
		{name: "PAGE_READER_MODEL", into: &c.ReaderModel},
		{name: "PAGE_READER_BASE_URL", into: &c.ReaderURL, fallback: pagereader.DefaultBase},
		{name: "PAGE_READER_API_KEY", into: &c.ReaderKey},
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
	if (c.ReaderModel == "") != (c.ReaderKey == "") {
		problems = append(problems, errors.New("PAGE_READER_MODEL and PAGE_READER_API_KEY belong together: set both, or neither"))
	}
	return c, errors.Join(problems...)
}

func FromEnvironment() (Config, error) { return ReadConfig(os.Getenv, os.ReadFile) }
