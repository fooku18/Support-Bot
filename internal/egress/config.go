package egress

import (
	"cmp"
	"errors"
	"fmt"
	"maps"
	"net/url"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"lumi/internal/netguard"
)

const (
	publicHosts   = "EGRESS_HOSTS"
	internalHosts = "EGRESS_INTERNAL_HOSTS"
	registryHost  = "REGISTRY_PROXY_HOST"
	imagePrefixes = "REGISTRY_PROXY_ALLOWED_PREFIXES"
	tokenRealm    = "REGISTRY_PROXY_TOKEN_REALM"
	storageHosts  = "REGISTRY_PROXY_REDIRECT_HOSTS"
	loginFile     = "REGISTRY_PROXY_CREDENTIALS_FILE"
	certFile      = "REGISTRY_PROXY_TLS_CERT_FILE"
	keyFile       = "REGISTRY_PROXY_TLS_KEY_FILE"
)

type target struct {
	host string
	port uint16
}

func (t target) String() string { return t.host + ":" + strconv.Itoa(int(t.port)) }

type Config struct {
	Listen   string
	hosts    map[target]bool
	registry *registry
}

func ReadConfig(env func(string) string) (Config, error) {
	c := Config{Listen: cmp.Or(env("LISTEN"), ":3128"), hosts: map[target]bool{}}
	var problems []error
	for _, internal := range []bool{false, true} {
		setting := publicHosts
		if internal {
			setting = internalHosts
		}
		for i, entry := range netguard.Entries(env(setting)) {
			t, err := readTarget(entry, internal)
			if err != nil {
				problems = append(problems, fmt.Errorf("%s: %s %w", setting, shown(entry, i), err))
				continue
			}
			c.hosts[t] = internal
		}
	}
	images, err := readRegistry(env)
	c.registry = images
	if len(c.hosts) == 0 && images == nil && err == nil && len(problems) == 0 {
		err = fmt.Errorf("%s is not set: list the hosts sandboxes may reach, such as registry.npmjs.org or files.example.com:80", publicHosts)
	}
	return c, errors.Join(append(problems, err)...)
}

func readTarget(entry string, internal bool) (target, error) {
	given, service, found := strings.Cut(entry, ":")
	port := uint64(443)
	if found {
		var err error
		if port, err = strconv.ParseUint(service, 10, 16); err != nil || port == 0 {
			return target{}, errors.New("is not a host name, or one with a port such as files.example.com:80; leave out https:// and paths")
		}
	}
	host, ok := netguard.Name(given)
	if !ok {
		return target{}, errors.New("is not a host name such as registry.npmjs.org; an address, a wildcard and letters outside ASCII are not possible")
	}
	if !internal && netguard.Local(host) {
		return target{}, fmt.Errorf("is a name of your own network; it belongs to %s", internalHosts)
	}
	return target{host, uint16(port)}, nil
}

var harmless = regexp.MustCompile(`^[A-Za-z0-9._*:-]{1,253}$`)

func shown(entry string, index int) string {
	if harmless.MatchString(entry) {
		return strconv.Quote(entry)
	}
	return fmt.Sprintf("entry %d", index+1)
}

func readRegistry(env func(string) string) (*registry, error) {
	settings := map[string]string{}
	var missing []string
	for _, name := range []string{registryHost, imagePrefixes, tokenRealm, storageHosts, loginFile, certFile, keyFile} {
		if settings[name] = strings.TrimSpace(env(name)); settings[name] == "" {
			missing = append(missing, name)
			delete(settings, name)
		}
	}
	if len(settings) == 0 {
		return nil, nil
	}
	if len(missing) > 0 {
		return nil, fmt.Errorf("%s: not set, but %s is; private images need all of them", strings.Join(missing, ", "), slices.Min(slices.Collect(maps.Keys(settings))))
	}
	var problems []error
	r := &registry{storage: map[string]bool{}, login: settings[loginFile], cert: settings[certFile], key: settings[keyFile], tokens: map[string]token{}, renewing: map[string]chan struct{}{}}
	var ok bool
	if r.host, ok = netguard.Name(settings[registryHost]); !ok {
		problems = append(problems, fmt.Errorf("%s: not a host name such as registry.example.com", registryHost))
	}
	for i, entry := range netguard.Entries(settings[imagePrefixes]) {
		prefix := strings.TrimRight(entry, "/")
		if !repository.MatchString(prefix) {
			problems = append(problems, fmt.Errorf("%s: entry %d is not the path of a repository such as group/images", imagePrefixes, i+1))
		}
		r.prefixes = append(r.prefixes, prefix)
	}
	for i, entry := range netguard.Entries(settings[storageHosts]) {
		host, ok := netguard.Name(entry)
		if !ok {
			problems = append(problems, fmt.Errorf("%s: entry %d is not a host name", storageHosts, i+1))
		}
		r.storage[host] = true
	}
	realm, err := url.Parse(settings[tokenRealm])
	if err != nil || realm.Scheme != "https" || realm.Host == "" || realm.User != nil || realm.RawQuery != "" || realm.Fragment != "" {
		problems = append(problems, fmt.Errorf("%s: not a plain https address such as https://gitlab.example.com/jwt/auth; the registry names it in the WWW-Authenticate header of /v2/", tokenRealm))
	}
	r.realm = realm
	for _, name := range []string{loginFile, certFile, keyFile} {
		if !filepath.IsAbs(settings[name]) {
			problems = append(problems, fmt.Errorf("%s: not an absolute path", name))
		}
	}
	if len(problems) == 0 {
		_, _, err := r.readLogin()
		problems = append(problems, err, r.checkCertificate(time.Now()))
	}
	return r, errors.Join(problems...)
}
