package app

import (
	"errors"
	"strings"
	"testing"

	"lumi/internal/netguard"
	"lumi/internal/spec"
)

func TestTheClientForAddressesSomebodyElseChose(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "EGR-14", "EGR-15", "EGR-18")
	env := map[string]string{"DATABASE_URL": "postgres://db.example.com/lumi", "ENCRYPTION_KEY": "x", "MODEL_CATALOG": "[]", "MODEL_DEFAULT_KEY": "x"}
	read := func(refused string) (Config, error) {
		env["REFUSED_DESTINATIONS"] = refused
		return ReadConfig(func(name string) string { return env[name] }, nil)
	}
	c, err := read("*.mesh.example.com 93.184.216.0/24")
	if err != nil {
		t.Fatal(err)
	}
	for address, want := range map[string]netguard.Reason{
		"https://www.mesh.example.com/": netguard.Excluded, "https://93.184.216.34/": netguard.Excluded, "http://127.0.0.1/": netguard.Forbidden,
		"http://10.0.0.1/": netguard.Private, "https://example.com:5432/": netguard.OtherPort,
	} {
		answer, err := c.Outside().Get(address)
		if err == nil {
			answer.Body.Close()
		}
		if own := (*netguard.Error)(nil); !errors.As(err, &own) || own.Reason != want {
			t.Errorf("%s: %v", address, err)
		}
	}
	if _, err := read("https://mesh.example.com"); err == nil || !strings.HasPrefix(err.Error(), "REFUSED_DESTINATIONS: entry 1 ") {
		t.Error(err)
	}
}
