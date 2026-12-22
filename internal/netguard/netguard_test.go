package netguard

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"lumi/e2e/fakedns"
	"lumi/internal/spec"
)

const (
	somewhere = "93.184.216.34"
	another   = "2606:2800:21f:cb07:6820:80da:af6b:8b2c"
)

type outside struct {
	*fakedns.Server
	mu     sync.Mutex
	dialed []string
	at     map[string]string
}

func world(t *testing.T) *outside {
	t.Helper()
	names, err := fakedns.Start()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(names.Close)
	return &outside{Server: names, at: map[string]string{}}
}

func (o *outside) connect(ctx context.Context, network, address string) (net.Conn, error) {
	o.mu.Lock()
	o.dialed = append(o.dialed, address)
	local := o.at[address]
	o.mu.Unlock()
	if local == "" {
		return nil, errors.New("nobody listens there")
	}
	return new(net.Dialer).DialContext(ctx, network, local)
}

func (o *outside) host(t *testing.T, address string, h http.HandlerFunc) {
	server := httptest.NewServer(h)
	t.Cleanup(server.Close)
	o.at[address] = server.Listener.Addr().String()
}

func (o *outside) reached() []string {
	o.mu.Lock()
	defer o.mu.Unlock()
	return slices.Clone(o.dialed)
}

func (o *outside) guard(refused string) *Dialer {
	d, err := ParseDestinations(refused)
	if err != nil {
		panic(err)
	}
	out := Outside(d)
	out.Resolver, out.Connect = o.Resolver(), o.connect
	return out
}

func get(d *Dialer, address string) (string, error) {
	client := &http.Client{Transport: d.Transport(), Timeout: 5 * time.Second}
	defer client.CloseIdleConnections()
	answer, err := client.Get(address)
	if err != nil {
		return "", err
	}
	defer answer.Body.Close()
	body, err := io.ReadAll(answer.Body)
	return string(body), err
}

func reason(err error) Reason {
	if own := (*Error)(nil); errors.As(err, &own) {
		return own.Reason
	}
	return Reason(fmt.Sprint(err))
}

func TestAddressesThatAreNotPublic(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "EGR-5", "EGR-6")
	kinds := map[kind][]string{
		public: {somewhere, another, "::ffff:93.184.216.34", "64:ff9b::5db8:d822", "172.32.0.1", "100.128.0.1", "192.169.0.1"},
		private: {
			"10.0.0.1", "172.16.0.1", "172.31.255.255", "192.168.1.1", "100.64.0.1", "fd12:3456::1", "fc00::1",
			"::ffff:10.0.0.1", "64:ff9b::a00:1",
		},
		forbidden: {
			"127.0.0.1", "127.255.0.1", "0.0.0.0", "0.1.2.3", "::", "::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::127.0.0.1", "64:ff9b::7f00:1", "64:ff9b:1::a00:1",
			"169.254.169.254", "::ffff:169.254.169.254", "64:ff9b::a9fe:a9fe", "fe80::1", "fe80::1%eth0", "fec0::1", "fd00:ec2::254", "fd20:ce::254", "fd00:c1::a9fe:a9fe", "fd00:42::42", "fd00:a9fe:a9fe::1",
			"100.100.100.200", "168.63.129.16", "224.0.0.1", "255.255.255.255", "240.0.0.1", "ff02::1", "192.0.2.1", "198.18.0.1", "203.0.113.1", "192.88.99.1",
			"2002:7f00:1::1", "2001:0:7f00:1::1", "2001:db8::1", "100::1",
		},
	}
	for want, list := range kinds {
		for _, a := range list {
			if got := classify(netip.MustParseAddr(a)); got != want {
				t.Errorf("%s is of kind %d, not %d", a, got, want)
			}
		}
	}
	if classify(netip.Addr{}) != forbidden {
		t.Error("no address at all is not refused")
	}
}

func TestHostNames(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "EGR-3")
	for given, want := range map[string]string{
		"Registry.NPMjs.org": "registry.npmjs.org", "example.com.": "example.com", "xn--bcher-kva.example": "xn--bcher-kva.example",
		"3com.example": "3com.example", "0xc0.example.com": "0xc0.example.com", "nexus": "nexus", "my_bucket.example.com": "my_bucket.example.com",
	} {
		if got, ok := Name(given); !ok || got != want {
			t.Errorf("%q is read as %q, %v", given, got, ok)
		}
	}
	for _, given := range []string{
		"", ".", "example.com..", "example..com", ".example.com", "-a.example.com", "a-.example.com", "*.example.com", "a b.example.com", "example.com/x", "user@example.com",
		"127.0.0.1", "127.1", "2130706433", "0x7f000001", "0x7f.0.0.1", "0x7f.1", "0177.0.0.1", "017700000001", "192.168.1", "1.2.3.4.", "example.0x", "[::1]", "::1",
		"bücher.example", "ｅxample.com", "example。com", "１２７.0.0.1", "example.\u212Aom", "exa\u00admple.com", "example.com\x00.org", "example.com\r\n",
		strings.Repeat("a", 64) + ".example.com", strings.Repeat("abcdefg.", 32) + "example.com",
	} {
		if got, ok := Name(given); ok {
			t.Errorf("%q passes as the host name %q", given, got)
		}
	}
}

func TestTheServerConnectsToPublicAddressesOnly(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "EGR-14")
	o := world(t)
	o.Point("page.example.com", somewhere)
	o.Point("inside.example.com", "10.0.0.5")
	o.Point("mixed.example.com", somewhere, "192.168.0.9")
	o.Point("mapped.example.com", "::ffff:127.0.0.1")
	o.Point("metadata.example.com", "169.254.169.254")
	o.host(t, somewhere+":80", func(w http.ResponseWriter, r *http.Request) {
		if to := r.URL.Query().Get("to"); to != "" {
			http.Redirect(w, r, to, http.StatusFound)
			return
		}
		fmt.Fprint(w, "public ", r.Host)
	})
	d := o.guard("")
	for _, address := range []string{"http://page.example.com/", "http://PAGE.example.com./", "http://" + somewhere + "/", "http://page.example.com/?to=http://page.example.com/"} {
		if body, err := get(d, address); err != nil || !strings.HasPrefix(body, "public ") {
			t.Errorf("%s: %q, %v", address, body, err)
		}
	}
	before := len(o.reached())
	for address, want := range map[string]Reason{
		"http://inside.example.com/": Private, "http://mixed.example.com/": Private, "http://mapped.example.com/": Forbidden, "http://metadata.example.com/": Forbidden,
		"http://127.0.0.1/": Forbidden, "http://[::1]/": Forbidden, "http://[::ffff:7f00:1]/": Forbidden, "http://10.0.0.5/": Private, "http://0/": NotAHost,
		"http://127.1/": NotAHost, "http://2130706433/": NotAHost, "http://0x7f.1/": NotAHost, "http://0177.0.0.1/": NotAHost,
		"http://nexus/": Private, "http://localhost/": Private, "http://files.internal/": Private, "http://Files.LOCAL./": Private, "http://db.team.svc/": Private,
		"http://page.example.com:8080/": OtherPort, "http://page.example.com:22/": OtherPort, "http://nowhere.example.com/": Unresolved,
	} {
		if body, err := get(d, address); reason(err) != want {
			t.Errorf("%s: %q, %v; want %q", address, body, err, want)
		}
	}
	if now := o.reached(); len(now) != before {
		t.Errorf("a refused address was dialed: %v", now[before:])
	}
	for _, name := range o.Asked() {
		if !strings.Contains(name, ".example.com") {
			t.Errorf("%s was looked up", name)
		}
	}
	for to, want := range map[string]Reason{"http://inside.example.com/": Private, "http://127.0.0.1/": Forbidden, "http://169.254.169.254/latest/meta-data": Forbidden, "http://page.example.com:9000/": OtherPort} {
		if body, err := get(d, "http://page.example.com/?to="+to); reason(err) != want {
			t.Errorf("a redirect to %s: %q, %v; want %q", to, body, err, want)
		}
	}
}

func TestANameThatChangesItsAddress(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "EGR-5", "EGR-14")
	o := world(t)
	o.Point("rebind.example.com", somewhere)
	o.Point("rebind.example.com", "127.0.0.1")
	o.host(t, somewhere+":80", func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, "public") })
	d := o.guard("")
	if body, err := get(d, "http://rebind.example.com/"); err != nil || body != "public" {
		t.Fatalf("%q, %v", body, err)
	}
	if got := o.reached(); !slices.Equal(got, []string{somewhere + ":80"}) {
		t.Errorf("dialed %v, not the address that was checked", got)
	}
	if got := o.Asked(); len(got) != 1 {
		t.Errorf("the name was looked up %d times for one connection", len(got))
	}
	if body, err := get(d, "http://rebind.example.com/"); reason(err) != Forbidden {
		t.Errorf("after the change: %q, %v", body, err)
	}
}

func TestAProxyOfTheEnvironmentIsNotUsed(t *testing.T) {
	spec.Covers(t, "EGR-14")
	asked := make(chan string, 1)
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { asked <- r.URL.String() }))
	defer proxy.Close()
	t.Setenv("HTTP_PROXY", proxy.URL)
	if get := Outside(Destinations{}).Transport().Proxy; get != nil {
		t.Error("a proxy decides where the connection goes")
	}
	o := world(t)
	o.Point("page.example.com", somewhere)
	o.host(t, somewhere+":80", func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, "direct") })
	if body, err := get(o.guard(""), "http://page.example.com/"); err != nil || body != "direct" {
		t.Errorf("%q, %v", body, err)
	}
	select {
	case address := <-asked:
		t.Errorf("the proxy was asked for %s", address)
	default:
	}
}

func TestDestinationsTheOperatorRefuses(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "EGR-15")
	o := world(t)
	o.Point("page.example.com", somewhere)
	o.Point("www.mesh.example.com", somewhere)
	o.Point("mesh.example.com", somewhere)
	o.Point("one.example.net", somewhere)
	o.host(t, somewhere+":80", func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, "public") })
	for refused, list := range map[string]map[string]bool{
		"*.Mesh.example.com, one.example.net.":    {"www.mesh.example.com": false, "one.example.net": false, "WWW.mesh.example.com.": false, "mesh.example.com": true, "page.example.com": true},
		"93.184.216.0/24":                         {"page.example.com": false, somewhere: false, "[::ffff:93.184.216.34]": false},
		"8.8.8.8 2606:2800::/32\n93.184.217.0/24": {"page.example.com": true},
		"64:ff9b::/96":                            {"[64:ff9b::5db8:d822]": false, "page.example.com": true},
	} {
		d := o.guard(refused)
		for host, open := range list {
			body, err := get(d, "http://"+host+"/")
			if open && err != nil || !open && reason(err) != Excluded {
				t.Errorf("with %q, %s: %q, %v", refused, host, body, err)
			}
		}
	}
	for _, wrong := range []string{"10.0.0.0/33", "https://example.com", "*", "*.*.example.com", "example.com:443", "::ffff:10.0.0.0/104"} {
		if _, err := ParseDestinations("example.com, " + wrong); err == nil || !strings.Contains(err.Error(), "entry 2 ") {
			t.Errorf("%q: %v", wrong, err)
		}
	}
}

func TestTheNextAddressIsTried(t *testing.T) {
	t.Parallel()
	o := world(t)
	o.Point("two.example.com", another, somewhere)
	o.host(t, somewhere+":80", func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, "second") })
	if body, err := get(o.guard(""), "http://two.example.com/"); err != nil || body != "second" {
		t.Errorf("%q, %v after %v", body, err, o.reached())
	}
	o.Point("gone.example.com", another)
	if _, err := get(o.guard(""), "http://gone.example.com/"); reason(err) != Unreachable {
		t.Error(err)
	}
}
