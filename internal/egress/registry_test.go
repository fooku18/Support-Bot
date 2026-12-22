package egress

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"math/big"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"lumi/e2e/patience"
	"lumi/internal/spec"
)

const (
	images  = "registry.example.com"
	gitlab  = "gitlab.example.com"
	storage = "storage.example.net"
	realm   = "https://" + gitlab + "/jwt/auth"
	sign    = "X-Signature=signed-0123"
)

type call struct {
	host, method, path, query, auth, cookie string
	header                                  http.Header
}

type privateRegistry struct {
	*internet
	mu        sync.Mutex
	calls     []call
	password  string
	issued    int
	valid     map[string]bool
	life      any
	challenge string
	location  string
	manifest  func(w http.ResponseWriter, r *http.Request) bool
	layer     []byte
	crowd     int
	arrived   *sync.Cond
}

func (g *privateRegistry) digest() string { return fmt.Sprintf("sha256:%x", sha256.Sum256(g.layer)) }

func newRegistry(t *testing.T) *privateRegistry {
	g := &privateRegistry{internet: newInternet(t), password: "pull-password-0123", valid: map[string]bool{}, life: 300, layer: bytes.Repeat([]byte("layer "), 50_000)}
	g.arrived = sync.NewCond(&g.mu)
	g.challenge = `Bearer realm="` + realm + `",service="container_registry",scope="repository:x:pull"`
	g.location = "https://" + storage + "/blobs/a?" + sign
	g.Point(images, registryAt)
	g.Point(gitlab, tokensAt)
	g.Point(storage, storageAt)
	g.Point("stranger.example.org", strangerAt)
	g.site(registryAt+":443", g.record(g.registry))
	g.site(tokensAt+":443", g.record(g.tokens))
	g.site(storageAt+":443", g.record(func(w http.ResponseWriter, r *http.Request) {
		http.ServeContent(w, r, "", time.Time{}, bytes.NewReader(g.layer))
	}))
	for _, address := range []string{strangerAt + ":443", storageAt + ":80", storageAt + ":8443"} {
		g.site(address, g.record(echo))
	}
	return g
}

func (g *privateRegistry) record(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		g.mu.Lock()
		defer g.mu.Unlock()
		g.calls = append(g.calls, call{r.Host, r.Method, r.URL.Path, r.URL.RawQuery, r.Header.Get("Authorization"), r.Header.Get("Cookie"), r.Header.Clone()})
		h(w, r)
	}
}

func (g *privateRegistry) registry(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Set-Cookie", "session=cookie-0123")
	if !g.valid[r.Header.Get("Authorization")] {
		g.crowd--
		g.arrived.Broadcast()
		for g.crowd > 0 {
			g.arrived.Wait()
		}
		w.Header().Set("WWW-Authenticate", g.challenge)
		http.Error(w, "upstream-text-0123", http.StatusUnauthorized)
		return
	}
	if g.manifest != nil && g.manifest(w, r) {
		return
	}
	if strings.Contains(r.URL.Path, "/blobs/") {
		http.Redirect(w, r, g.location, http.StatusTemporaryRedirect)
		return
	}
	w.Header().Set("Content-Type", "application/vnd.oci.image.manifest.v1+json")
	w.Header().Set("Docker-Content-Digest", "sha256:"+strings.Repeat("a", 64))
	fmt.Fprint(w, `{"schemaVersion":2}`)
}

func (g *privateRegistry) tokens(w http.ResponseWriter, r *http.Request) {
	if user, password, _ := r.BasicAuth(); user != "puller" || password != g.password {
		http.Error(w, "upstream-text-0123", http.StatusUnauthorized)
		return
	}
	g.issued++
	key := fmt.Sprintf("token-0123-%d", g.issued)
	g.valid["Bearer "+key] = true
	json.NewEncoder(w).Encode(map[string]any{"token": key, "expires_in": g.life})
}

func (g *privateRegistry) seen(host string) []call {
	g.mu.Lock()
	defer g.mu.Unlock()
	var out []call
	for _, c := range g.calls {
		if c.host == host {
			out = append(out, c)
		}
	}
	return out
}

func (g *privateRegistry) set(change func()) {
	g.mu.Lock()
	defer g.mu.Unlock()
	change()
}

func (g *privateRegistry) leaf(name string, until time.Time, change ...func(*x509.Certificate)) (cert, key []byte) {
	secret, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		g.t.Fatal(err)
	}
	template := &x509.Certificate{SerialNumber: big.NewInt(time.Now().UnixNano()), Subject: pkix.Name{CommonName: "leaf"}, DNSNames: []string{name}, NotBefore: time.Now().Add(-time.Hour), NotAfter: until}
	for _, c := range change {
		c(template)
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &secret.PublicKey, secret)
	if err != nil {
		g.t.Fatal(err)
	}
	raw, err := x509.MarshalPKCS8PrivateKey(secret)
	if err != nil {
		g.t.Fatal(err)
	}
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: raw})
}

func (g *privateRegistry) write(path string, content []byte) {
	g.t.Helper()
	if err := os.WriteFile(path, content, 0o600); err != nil {
		g.t.Fatal(err)
	}
}

func (g *privateRegistry) env() map[string]string {
	dir := g.t.TempDir()
	env := map[string]string{
		"REGISTRY_PROXY_HOST": images, "REGISTRY_PROXY_ALLOWED_PREFIXES": "group/images/, base", "REGISTRY_PROXY_TOKEN_REALM": realm, "REGISTRY_PROXY_REDIRECT_HOSTS": storage,
		"REGISTRY_PROXY_CREDENTIALS_FILE": filepath.Join(dir, "login"), "REGISTRY_PROXY_TLS_CERT_FILE": filepath.Join(dir, "crt"), "REGISTRY_PROXY_TLS_KEY_FILE": filepath.Join(dir, "key"),
	}
	g.write(env["REGISTRY_PROXY_CREDENTIALS_FILE"], []byte(`{"auths":{"https://`+images+`":{"username":"puller","password":"pull-password-0123"}}}`))
	cert, key := g.leaf(images, time.Now().Add(90*24*time.Hour))
	g.write(env["REGISTRY_PROXY_TLS_CERT_FILE"], cert)
	g.write(env["REGISTRY_PROXY_TLS_KEY_FILE"], key)
	return env
}

type docker struct {
	b      *bench
	client *http.Client
	raw    journal
}

func (b *bench) docker(env map[string]string) *docker {
	b.t.Helper()
	cert, err := os.ReadFile(env["REGISTRY_PROXY_TLS_CERT_FILE"])
	if err != nil {
		b.t.Fatal(err)
	}
	client := b.client()
	trusted := x509.NewCertPool()
	trusted.AppendCertsFromPEM(cert)
	client.Transport.(*http.Transport).TLSClientConfig = &tls.Config{RootCAs: trusted}
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return &docker{b: b, client: client}
}

func (d *docker) ask(method, path string, header ...string) (*http.Response, string) {
	d.b.t.Helper()
	req, err := http.NewRequest(method, "https://"+images+path, nil)
	if err != nil {
		d.b.t.Fatal(err)
	}
	for i := 0; i < len(header); i += 2 {
		req.Header.Set(header[i], header[i+1])
	}
	answer, err := d.client.Do(req)
	if err != nil {
		d.b.t.Fatalf("%s %s: %v", method, path, err)
	}
	defer answer.Body.Close()
	body, err := io.ReadAll(answer.Body)
	if err != nil {
		d.b.t.Errorf("%s %s broke off: %v", method, path, err)
	}
	answer.Header.Write(&d.raw)
	d.raw.Write([]byte(body))
	return answer, string(body)
}

func (d *docker) sawNoSecret() {
	d.b.t.Helper()
	for _, secret := range []string{"password-0123", "cHVsbGVyOnB1bGwt", "token-0123", "cookie-0123", "signed-0123", "upstream-text-0123", realm} {
		if strings.Contains(d.raw.String(), secret) {
			d.b.t.Errorf("the sandbox sees %q", secret)
		}
		if strings.Contains(d.b.log.String(), secret) {
			d.b.t.Errorf("the log holds %q", secret)
		}
	}
}

func TestPullingAPrivateImage(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "EGR-8", "EGR-10", "EGR-11")
	g := newRegistry(t)
	env := g.env()
	b := start(g.internet, env)
	d := b.docker(env)
	if answer, body := d.ask("GET", "/v2/"); answer.StatusCode != 200 || strings.TrimSpace(body) != "{}" || len(g.seen(images)) != 0 {
		t.Errorf("%s %q", answer.Status, body)
	}
	const accept = "application/vnd.oci.image.index.v1+json"
	answer, _ := d.ask("HEAD", "/v2/group/images/web/manifests/latest", "Accept", accept, "Authorization", "Bearer own-0123", "Cookie", "own=0123")
	if answer.StatusCode != 200 || answer.Header.Get("Docker-Content-Digest") != "sha256:"+strings.Repeat("a", 64) || answer.ContentLength != 19 || answer.Header.Get("Docker-Distribution-Api-Version") != "registry/2.0" {
		t.Errorf("%s %v", answer.Status, answer.Header)
	}
	if answer, body := d.ask("GET", "/v2/group/images/web/manifests/latest"); answer.StatusCode != 200 || body != `{"schemaVersion":2}` {
		t.Errorf("%s %q", answer.Status, body)
	}
	if answer, body := d.ask("GET", "/v2/group/images/web/blobs/"+g.digest()); answer.StatusCode != 200 || body != string(g.layer) {
		t.Errorf("%s with %d bytes", answer.Status, len(body))
	}
	if answer, body := d.ask("GET", "/v2/group/images/web/blobs/"+g.digest(), "Range", "bytes=6-10"); answer.StatusCode != 206 || body != "layer" || answer.Header.Get("Content-Range") == "" {
		t.Errorf("%s %q", answer.Status, body)
	}
	d.sawNoSecret()

	logins := g.seen(gitlab)
	if len(logins) != 1 || logins[0].query != "scope=repository%3Agroup%2Fimages%2Fweb%3Apull&service=container_registry" || !strings.HasPrefix(logins[0].auth, "Basic ") {
		t.Errorf("the token service was asked %+v", logins)
	}
	for _, c := range g.seen(images) {
		if c.auth != "" && c.auth != "Bearer token-0123-1" || c.cookie != "" {
			t.Errorf("the registry got %+v", c)
		}
	}
	if first := g.seen(images)[0]; first.header.Get("Accept") != accept || first.method != "HEAD" {
		t.Errorf("the registry got %+v", first)
	}
	for _, c := range g.seen(storage) {
		if c.auth != "" || c.cookie != "" || c.query != sign {
			t.Errorf("the storage got %+v", c)
		}
	}
	if got := b.log.lines("image"); len(got) != 4 || got[2]["image"] != "group/images/web" || got[2]["bytes"].(float64) != float64(len(g.layer)) {
		t.Errorf("logged %v", got)
	}
}

func TestWhatCanBePulled(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "EGR-9", "EGR-17")
	g := newRegistry(t)
	env := g.env()
	b := start(g.internet, env)
	d := b.docker(env)
	for _, method := range []string{"POST", "PUT", "PATCH", "DELETE", "OPTIONS"} {
		if answer, _ := d.ask(method, "/v2/base/manifests/1"); answer.StatusCode != 405 || answer.Header.Get("Allow") != "GET, HEAD" {
			t.Errorf("%s: %s", method, answer.Status)
		}
	}
	for path, status := range map[string]int{
		"/v2": 404, "/": 404, "/v2/_catalog": 404, "/v2/base/tags/list": 404, "/v2/base/blobs/uploads/": 404, "/v2/base/../secret/manifests/1": 404, "/v2//base/manifests/1": 404,
		"/v2/Base/manifests/1": 404, "/v2/group%2Fimages/manifests/1": 404, "/v2/base/manifests/latest?ns=x": 404, "/v2/base/blobs/latest": 404, "/v2/base/blobs/sha256:abc": 404, "/v2/base/manifests/-a": 404,
		"/v2/group/manifests/1": 403, "/v2/group/imagesque/manifests/1": 403, "/v2/base2/manifests/1": 403, "/v2/other/base/manifests/1": 403, "/v2/basement/base/manifests/1": 403,
	} {
		answer, body := d.ask("GET", path)
		if answer.StatusCode != status || !strings.HasPrefix(body, `{"errors":[{"code":"`) {
			t.Errorf("%s: %s %s", path, answer.Status, body)
		}
	}
	if calls := g.calls; len(calls) != 0 {
		t.Errorf("a refused request reached %+v", calls)
	}
	advised := false
	for _, l := range b.log.lines("image refused") {
		advised = advised || l["image"] == "group/imagesque" && l["advice"] == "add group/imagesque to REGISTRY_PROXY_ALLOWED_PREFIXES" && l["host"] == images
	}
	if !advised {
		t.Error("the log does not say how to allow a repository")
	}
	for _, path := range []string{"/v2/base/manifests/1", "/v2/base/deep/er/manifests/v1.2_x-3", "/v2/group/images/manifests/sha256:" + strings.Repeat("0", 64)} {
		if answer, body := d.ask("GET", path); answer.StatusCode != 200 {
			t.Errorf("%s: %s %s", path, answer.Status, body)
		}
	}
}

func TestWhereTheLoginGoes(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "EGR-10", "EGR-19")
	g := newRegistry(t)
	env := g.env()
	b := start(g.internet, env)
	d := b.docker(env)
	for _, challenge := range []string{
		`Bearer realm="https://stranger.example.org/jwt/auth",service="container_registry"`, `Bearer realm="` + realm + `/other",service="x"`, `Bearer realm="http://` + gitlab + `/jwt/auth",service="x"`,
		`Bearer realm="https://` + gitlab + `@stranger.example.org/jwt/auth"`, `Basic realm="` + realm + `"`, `Bearer service="x"`, "",
	} {
		g.set(func() { g.challenge = challenge })
		if answer, body := d.ask("GET", "/v2/base/manifests/1"); answer.StatusCode != 502 || !strings.Contains(body, "the registry proxy could not reach the registry (it ") {
			t.Errorf("%s: %s %s", challenge, answer.Status, body)
		}
	}
	if got := append(g.seen("stranger.example.org"), g.seen(gitlab)...); len(got) != 0 {
		t.Errorf("the login was taken to %+v", got)
	}
	g.set(func() { g.challenge = `bearer Realm="https:\/\/` + gitlab + `/jwt/auth" , service="a \"quoted\" one"` })
	if answer, body := d.ask("GET", "/v2/base/manifests/1"); answer.StatusCode != 200 {
		t.Errorf("%s %s", answer.Status, body)
	}
	if got := g.seen(gitlab); len(got) != 1 || !strings.HasSuffix(got[0].query, "service=a+%22quoted%22+one") {
		t.Errorf("the token service was asked %+v", got)
	}
	d.sawNoSecret()
}

func TestWhereDownloadsAreFollowed(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "EGR-11", "EGR-19")
	g := newRegistry(t)
	env := g.env()
	b := start(g.internet, env)
	d := b.docker(env)
	layer := "/v2/base/blobs/" + g.digest()
	for _, location := range []string{
		"https://stranger.example.org/a?" + sign, "http://" + storage + "/a?" + sign, "https://" + storage + ":8443/a?" + sign, "https://user:pw@" + storage + "/a", "https://eu." + storage + "/a", "/v2/base/blobs/x", "https://10.0.0.1/a",
	} {
		g.set(func() { g.location = location })
		if answer, body := d.ask("GET", layer); answer.StatusCode != 502 || !strings.Contains(body, `"code":"UNAVAILABLE"`) {
			t.Errorf("%s: %s %s", location, answer.Status, body)
		}
	}
	if got := append(g.seen("stranger.example.org"), g.seen(storage)...); len(got) != 0 {
		t.Errorf("a download was followed to %+v", got)
	}
	if l := b.log.lines("image refused")[0]; l["advice"] != "add stranger.example.org to REGISTRY_PROXY_REDIRECT_HOSTS" {
		t.Errorf("logged %v", l)
	}
	d.sawNoSecret()
	hops := 0
	g.site(storageAt+":443", func(w http.ResponseWriter, r *http.Request) {
		if hops++; hops%4 != 0 {
			http.Redirect(w, r, "/next", http.StatusFound)
			return
		}
		fmt.Fprint(w, "after four")
	})
	g.set(func() { g.location = "https://" + storage + ":443/a" })
	if answer, body := d.ask("GET", layer); answer.StatusCode != 502 || !strings.Contains(body, "too many redirects") || hops != 3 {
		t.Errorf("after %d hops: %s %s", hops, answer.Status, body)
	}
	hops = 1
	if answer, body := d.ask("GET", layer); answer.StatusCode != 200 || body != "after four" {
		t.Errorf("%s %s", answer.Status, body)
	}
}

func TestTokensAreUsedAgain(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "EGR-8", "EGR-12")
	g := newRegistry(t)
	env := g.env()
	b := start(g.internet, env)
	d := b.docker(env)
	pull := func(want int) {
		t.Helper()
		if answer, body := d.ask("GET", "/v2/base/manifests/1"); answer.StatusCode != want {
			t.Errorf("%s %s", answer.Status, body)
		}
	}
	for range 3 {
		pull(200)
	}
	if g.issued != 1 {
		t.Errorf("%d tokens for three pulls", g.issued)
	}
	g.set(func() { clear(g.valid) })
	pull(200)
	g.set(func() { clear(g.valid); g.life, g.crowd = "soon", 5 })
	var all sync.WaitGroup
	for range 5 {
		all.Go(func() { pull(200) })
	}
	all.Wait()
	if g.issued != 3 {
		t.Errorf("%d tokens, not one for each time they were taken back", g.issued)
	}
	g.set(func() { clear(g.valid); g.life = 5; g.password = "renewed-password-0123" })
	pull(502)
	if l := b.log.lines("image refused"); len(l) != 1 || l[0]["reason"] != "the registry proxy could not reach the registry (the token service answered 401)" || l[0]["advice"] != "check the login in REGISTRY_PROXY_CREDENTIALS_FILE" {
		t.Errorf("logged %v", l)
	}
	g.write(env["REGISTRY_PROXY_CREDENTIALS_FILE"], []byte(`{"auths":{"`+images+`":{"auth":"cHVsbGVyOnJlbmV3ZWQtcGFzc3dvcmQtMDEyMw=="}}}`))
	pull(200)
	pull(200)
	if g.issued != 5 {
		t.Errorf("%d tokens; one that lives five seconds is not kept", g.issued)
	}
	d.sawNoSecret()

	cert, key := g.leaf(images, time.Now().Add(10*24*time.Hour))
	g.write(env["REGISTRY_PROXY_TLS_KEY_FILE"], key)
	g.write(env["REGISTRY_PROXY_TLS_CERT_FILE"], cert)
	if answer, _ := b.docker(env).ask("GET", "/v2/"); answer.StatusCode != 200 {
		t.Errorf("with the renewed certificate: %s", answer.Status)
	}
}

func TestTroubleOfTheRegistry(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "EGR-19")
	g := newRegistry(t)
	env := g.env()
	b := start(g.internet, env)
	d := b.docker(env)
	status := 0
	g.manifest = func(w http.ResponseWriter, r *http.Request) bool {
		w.Header().Set("Retry-After", "7")
		w.Header().Set("WWW-Authenticate", g.challenge)
		http.Error(w, "upstream-text-0123", status)
		return true
	}
	for given, want := range map[int]struct {
		status int
		text   string
	}{
		404: {404, `"code":"MANIFEST_UNKNOWN"`}, 403: {403, "the registry refused the registry proxy"}, 401: {403, "the registry refused"}, 416: {416, "RANGE_INVALID"}, 429: {429, "the registry asks to slow down"}, 500: {502, "the registry answered with an error"}, 204: {502, "error"},
	} {
		g.set(func() { status = given })
		answer, body := d.ask("GET", "/v2/base/manifests/1")
		if answer.StatusCode != want.status || !strings.Contains(body, want.text) || (given == 429) != (answer.Header.Get("Retry-After") == "7") {
			t.Errorf("%d becomes %s %s", given, answer.Status, body)
		}
	}
	d.sawNoSecret()
	g.set(func() {
		g.manifest = func(w http.ResponseWriter, r *http.Request) bool {
			io.WriteString(w, "half")
			w.(http.Flusher).Flush()
			panic(http.ErrAbortHandler)
		}
	})
	req, _ := http.NewRequest("GET", "https://"+images+"/v2/base/manifests/1", nil)
	answer, err := d.client.Do(req)
	if err == nil {
		_, err = io.ReadAll(answer.Body)
		answer.Body.Close()
	}
	if err == nil {
		t.Error("half an answer looks whole")
	}
}

func TestARegistryThatCannotBeReached(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "EGR-19")
	for want, change := range map[string]func(*bench){
		images + " is unreachable":                             func(b *bench) { delete(b.at, registryAt+":443") },
		gitlab + " is unreachable":                             func(b *bench) { delete(b.at, tokensAt+":443") },
		images + " has a certificate the proxy does not trust": func(b *bench) { b.proxy.config.registry.http.Transport.(*http.Transport).TLSClientConfig = nil },
	} {
		g := newRegistry(t)
		env := g.env()
		b := start(g.internet, env)
		d := b.docker(env)
		d.ask("GET", "/v2/")
		change(b)
		answer, body := d.ask("GET", "/v2/base/manifests/1")
		if answer.StatusCode != 502 || !strings.Contains(body, "the registry proxy could not reach the registry ("+want+")") {
			t.Errorf("%s: %s %s", want, answer.Status, body)
		}
	}
}

func TestTheCertificateRunsOut(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "EGR-13")
	g := newRegistry(t)
	env := g.env()
	config, err := ReadConfig(func(name string) string { return env[name] })
	if err != nil {
		t.Fatal(err)
	}
	log := &journal{}
	r := config.registry
	r.log = slog.New(slog.NewJSONHandler(log, nil))
	r.warnBeforeExpiry(time.Now().Add(59 * 24 * time.Hour))
	if log.String() != "" {
		t.Errorf("31 days before: %s", log)
	}
	r.warnBeforeExpiry(time.Now().Add(61 * 24 * time.Hour))
	if !strings.Contains(log.String(), "expires soon") || !strings.Contains(log.String(), `"days_left":28`) {
		t.Errorf("29 days before: %s", log)
	}
	cert, key := g.leaf(images, time.Now().Add(20*24*time.Hour))
	g.write(env["REGISTRY_PROXY_TLS_CERT_FILE"], cert)
	g.write(env["REGISTRY_PROXY_TLS_KEY_FILE"], key)
	b := start(g.internet, env)
	b.await("the warning at the start", func() bool { return strings.Contains(b.log.String(), "expires soon") })
}

func TestSettings(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "EGR-18")
	g := newRegistry(t)
	good := g.env()
	read := func(env map[string]string) error {
		_, err := ReadConfig(func(name string) string { return env[name] })
		return err
	}
	for _, env := range []map[string]string{good, hosts("a.example.com"), {"EGRESS_INTERNAL_HOSTS": "nexus:8081, pypi.internal.example.com"}, with(good, "EGRESS_HOSTS", "a.example.com\nb.example.com:80")} {
		if err := read(env); err != nil {
			t.Errorf("%v: %v", env, err)
		}
	}
	for entry, want := range map[string]string{
		"https://a.example.com": "EGRESS_HOSTS: entry 2 ", "a.example.com/x": "EGRESS_HOSTS: entry 2 ", "*.example.com": `EGRESS_HOSTS: "*.example.com" is not a host name`, "10.0.0.1": `EGRESS_HOSTS: "10.0.0.1" `,
		"127.1:80": `"127.1:80"`, "[::1]:443": "entry 2 ", "a.example.com:0": `"a.example.com:0"`, "a.example.com:http": `"a.example.com:http"`, "nexus": "it belongs to EGRESS_INTERNAL_HOSTS", "nexus.internal": "it belongs to EGRESS_INTERNAL_HOSTS", "bücher.example.com": "entry 2 ", "user:pw@a.example.com": "entry 2 ",
	} {
		err := read(hosts("ok.example.com, " + entry))
		if err == nil || !strings.Contains(err.Error(), want) || !strings.HasPrefix(err.Error(), "EGRESS_HOSTS: ") {
			t.Errorf("%s: %v", entry, err)
		}
	}
	if err := read(nil); err == nil || !strings.Contains(err.Error(), "EGRESS_HOSTS is not set") {
		t.Error(err)
	}
	if err := read(map[string]string{"EGRESS_HOSTS": "a", "EGRESS_INTERNAL_HOSTS": "*", "REGISTRY_PROXY_HOST": images}); err == nil || strings.Count(err.Error(), "\n") != 2 || !strings.Contains(err.Error(), "REGISTRY_PROXY_TLS_KEY_FILE: not set, but REGISTRY_PROXY_HOST is") {
		t.Errorf("not every problem is named: %v", err)
	}
	for name, values := range map[string][]string{
		"REGISTRY_PROXY_HOST": {"https://registry.example.com", "10.0.0.1", "other.example.com"}, "REGISTRY_PROXY_ALLOWED_PREFIXES": {"group/*", "Group", "/group", "group//x"},
		"REGISTRY_PROXY_TOKEN_REALM":    {"http://gitlab.example.com/jwt/auth", "https://user:secret-0123@gitlab.example.com/", "https://gitlab.example.com/?secret-0123", "gitlab.example.com"},
		"REGISTRY_PROXY_REDIRECT_HOSTS": {"*.example.net", "https://storage.example.net"}, "REGISTRY_PROXY_CREDENTIALS_FILE": {"login", filepath.Join(t.TempDir(), "gone")}, "REGISTRY_PROXY_TLS_CERT_FILE": {good["REGISTRY_PROXY_TLS_KEY_FILE"]},
	} {
		for _, value := range values {
			if err := read(with(good, name, value)); err == nil || strings.Contains(err.Error(), "secret-0123") || !strings.Contains(err.Error(), "REGISTRY_PROXY_") {
				t.Errorf("%s=%s: %v", name, value, err)
			}
		}
	}
	for _, login := range []string{"secret-0123", `{"auths":{"other.example.com":{"auth":"c2VjcmV0LTAxMjM6eA=="}}}`, `{"auths":{"` + images + `":{"username":"secret-0123"}}}`, `{"auths":{"` + images + `":{"auth":"c2VjcmV0LTAxMjM="}}}`, `{"auths":null}`} {
		env := g.env()
		g.write(env["REGISTRY_PROXY_CREDENTIALS_FILE"], []byte(login))
		if err := read(env); err == nil || strings.Contains(err.Error(), "secret-0123") || !strings.HasPrefix(err.Error(), "REGISTRY_PROXY_CREDENTIALS_FILE: ") {
			t.Errorf("%s: %v", login, err)
		}
	}
	later := time.Now().Add(time.Hour)
	leaves := map[string]func() ([]byte, []byte){
		"has expired": func() ([]byte, []byte) { return g.leaf(images, time.Now().Add(-time.Minute)) },
		"not valid yet": func() ([]byte, []byte) {
			return g.leaf(images, later, func(c *x509.Certificate) { c.NotBefore = time.Now().Add(time.Minute) })
		},
		"is not for": func() ([]byte, []byte) { return g.leaf("other.example.com", later) },
		"is a CA": func() ([]byte, []byte) {
			return g.leaf(images, later, func(c *x509.Certificate) { c.IsCA, c.BasicConstraintsValid = true, true })
		},
		"key that belongs": func() ([]byte, []byte) {
			cert, _ := g.leaf(images, later)
			_, key := g.leaf(images, later)
			return cert, key
		},
	}
	for _, want := range slices.Sorted(maps.Keys(leaves)) {
		env := g.env()
		cert, key := leaves[want]()
		g.write(env["REGISTRY_PROXY_TLS_CERT_FILE"], cert)
		g.write(env["REGISTRY_PROXY_TLS_KEY_FILE"], key)
		if err := read(env); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: %v", want, err)
		}
	}
}

func TestPullsOfOneRepositoryHoldUpNoOther(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "EGR-20")
	g := newRegistry(t)
	env := g.env()
	held := make(chan struct{})
	g.site(tokensAt+":443", func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.URL.RawQuery, "slow") {
			<-held
		}
		g.mu.Lock()
		defer g.mu.Unlock()
		g.tokens(w, r)
	})
	b := start(g.internet, env)
	var slow sync.WaitGroup
	for _, name := range []string{"one", "one", "two"} {
		slow.Go(func() {
			if answer, body := b.docker(env).ask("GET", "/v2/base/slow/"+name+"/manifests/1"); answer.StatusCode != 200 {
				t.Errorf("%s %s", answer.Status, body)
			}
		})
	}
	b.await("the slow pulls", func() bool { return len(g.seen(images)) == 3 })
	other := make(chan struct{})
	go func() {
		defer close(other)
		b.docker(env).ask("GET", "/v2/base/other/manifests/1")
	}()
	select {
	case <-other:
	case <-time.After(patience.For(3 * time.Second)):
		t.Error("a pull waits for the token of another repository")
	}
	close(held)
	slow.Wait()
	<-other
	if g.issued != 3 {
		t.Errorf("%d tokens for three repositories", g.issued)
	}
}

func TestADownloadEndsWithTheConnectionOfTheSandbox(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "EGR-23")
	g := newRegistry(t)
	env := g.env()
	left := make(chan struct{})
	g.site(storageAt+":443", func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, "some of it")
		w.(http.Flusher).Flush()
		<-r.Context().Done()
		close(left)
	})
	b := start(g.internet, env, func(l *Limits) { l.Idle = 500 * time.Millisecond })
	s, _, _ := b.connectTo(images + ":443")
	secure := tls.Client(s.TCPConn, &tls.Config{ServerName: images, InsecureSkipVerify: true})
	fmt.Fprintf(secure, "GET /v2/base/blobs/%s HTTP/1.1\r\nHost: %s\r\nContent-Length: 10\r\n\r\n", g.digest(), images)
	select {
	case <-left:
	case <-time.After(patience.For(5 * time.Second)):
		t.Error("the storage still sends to a sandbox that is gone")
	}
}
