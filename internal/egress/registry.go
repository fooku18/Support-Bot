package egress

import (
	"cmp"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"lumi/internal/netguard"
)

const (
	part   = `[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*`
	path   = part + `(?:/` + part + `)*`
	digest = `sha256:[a-f0-9]{64}|sha512:[a-f0-9]{128}`
	tag    = `[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}`

	mostHops     = 3
	mostTokens   = 1000
	tokenMargin  = 15 * time.Second
	shortToken   = time.Minute
	longToken    = time.Hour
	renewWarning = 30 * 24 * time.Hour
)

var (
	repository = regexp.MustCompile(`^` + path + `$`)
	pullable   = regexp.MustCompile(`^/v2/(` + path + `)/(?:manifests/(?:` + digest + `|` + tag + `)|blobs/(?:` + digest + `))$`)
	parameter  = regexp.MustCompile(`([a-zA-Z_]+)="((?:[^"\\]|\\.)*)"`)
	escaped    = regexp.MustCompile(`\\(.)`)
)

type registry struct {
	host             string
	prefixes         []string
	realm            *url.URL
	storage          map[string]bool
	login, cert, key string

	http  *http.Client
	log   *slog.Logger
	conns handoff

	mu       sync.Mutex
	tokens   map[string]token
	renewing map[string]chan struct{}
}

type token struct {
	value string
	until time.Time
}

type handoff struct {
	waiting chan net.Conn
	done    <-chan struct{}
}

func (h handoff) Accept() (net.Conn, error) {
	select {
	case c := <-h.waiting:
		return c, nil
	case <-h.done:
		return nil, net.ErrClosed
	}
}

func (h handoff) Close() error   { return nil }
func (h handoff) Addr() net.Addr { return &net.TCPAddr{} }

func (r *registry) prepare(ctx context.Context, dialer *netguard.Dialer, roots *x509.CertPool, log *slog.Logger) {
	transport := dialer.Transport()
	transport.TLSClientConfig = &tls.Config{RootCAs: roots}
	transport.DisableCompression = true
	transport.ForceAttemptHTTP2 = false
	transport.ResponseHeaderTimeout = 30 * time.Second
	r.http = &http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	r.log = log
	r.conns = handoff{make(chan net.Conn), ctx.Done()}
}

func (r *registry) serve(ctx context.Context, limits Limits) {
	server := &http.Server{
		Handler: r, ReadHeaderTimeout: limits.Header, IdleTimeout: time.Minute, MaxHeaderBytes: 64 << 10,
		TLSConfig: &tls.Config{MinVersion: tls.VersionTLS12, GetCertificate: func(*tls.ClientHelloInfo) (*tls.Certificate, error) { return r.certificate() }},
		Protocols: new(http.Protocols),
		ConnContext: func(ctx context.Context, c net.Conn) context.Context {
			return bound(ctx, c.(*tls.Conn).NetConn().(*taken).conn)
		},
		ErrorLog: slog.NewLogLogger(r.log.Handler(), slog.LevelWarn),
	}
	server.Protocols.SetHTTP1(true)
	go r.watchCertificate(ctx)
	server.ServeTLS(r.conns, "", "")
}

func (r *registry) hand(client net.Conn) {
	select {
	case r.conns.waiting <- client:
	case <-r.conns.done:
		client.Close()
	}
}

type pull struct {
	w     http.ResponseWriter
	req   *http.Request
	image string
	log   *slog.Logger
}

func (r *registry) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	w.Header().Set("Docker-Distribution-Api-Version", "registry/2.0")
	p := pull{w: w, req: req, log: r.log.With("host", r.host, "port", 443, "sandbox", sandboxOf(req.RemoteAddr))}
	if req.Method != http.MethodGet && req.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		p.refuse(http.StatusMethodNotAllowed, "UNSUPPORTED", "the registry proxy serves GET and HEAD only", "")
		return
	}
	if req.RequestURI == "/v2/" {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		io.WriteString(w, "{}\n")
		return
	}
	parts := pullable.FindStringSubmatch(req.RequestURI)
	if parts == nil {
		p.refuse(http.StatusNotFound, "NAME_UNKNOWN", "the registry proxy serves manifests and blobs only", "")
		return
	}
	p.image = parts[1]
	if !slices.ContainsFunc(r.prefixes, func(allowed string) bool { return strings.HasPrefix(p.image+"/", allowed+"/") }) {
		p.refuse(http.StatusForbidden, "DENIED", "the registry proxy does not serve "+p.image+": not under an allowed prefix", "add "+p.image+" to "+imagePrefixes)
		return
	}
	start := time.Now()
	answer, err := r.fetch(req, p.image)
	if err != nil {
		no := refusal{why: "no answer"}
		errors.As(err, &no)
		p.refuse(http.StatusBadGateway, "UNAVAILABLE", "the registry proxy could not reach the registry ("+no.why+")", no.advice)
		return
	}
	defer answer.Body.Close()
	if answer.StatusCode != http.StatusOK && answer.StatusCode != http.StatusPartialContent {
		p.replace(answer)
		return
	}
	for _, header := range []string{"Content-Type", "Content-Length", "Content-Range", "Content-Encoding", "Accept-Ranges", "Docker-Content-Digest", "Etag", "Last-Modified"} {
		if value := answer.Header.Get(header); value != "" {
			w.Header().Set(header, value)
		}
	}
	w.WriteHeader(answer.StatusCode)
	n, err := io.Copy(w, answer.Body)
	p.log.Info("image", "image", p.image, "status", answer.StatusCode, "bytes", n, "ms", time.Since(start).Milliseconds(), "complete", err == nil)
	if err != nil {
		panic(http.ErrAbortHandler)
	}
}

func (p pull) replace(answer *http.Response) {
	switch answer.StatusCode {
	case http.StatusNotFound:
		if strings.Contains(p.req.RequestURI, "/blobs/") {
			p.refuse(http.StatusNotFound, "BLOB_UNKNOWN", "blob unknown", "")
			return
		}
		p.refuse(http.StatusNotFound, "MANIFEST_UNKNOWN", "manifest unknown", "")
	case http.StatusUnauthorized, http.StatusForbidden:
		p.refuse(http.StatusForbidden, "DENIED", "the registry refused the registry proxy", "check that the login in "+loginFile+" may read this repository")
	case http.StatusRequestedRangeNotSatisfiable:
		p.refuse(http.StatusRequestedRangeNotSatisfiable, "RANGE_INVALID", "range not satisfiable", "")
	case http.StatusTooManyRequests:
		if wait := answer.Header.Get("Retry-After"); wait != "" {
			p.w.Header().Set("Retry-After", wait)
		}
		p.refuse(http.StatusTooManyRequests, "TOOMANYREQUESTS", "the registry asks to slow down", "")
	default:
		p.refuse(http.StatusBadGateway, "UNAVAILABLE", "the registry answered with an error", "")
	}
}

func (p pull) refuse(status int, code, why, advice string) {
	if p.req.Context().Err() != nil {
		return
	}
	p.log.Warn("image refused", "image", p.image, "reason", why, "advice", advice)
	p.w.Header().Set("Content-Type", "application/json; charset=utf-8")
	p.w.WriteHeader(status)
	json.NewEncoder(p.w).Encode(map[string]any{"errors": []map[string]string{{"code": code, "message": why}}})
}

func (r *registry) fetch(req *http.Request, name string) (*http.Response, error) {
	key := r.known(name)
	answer, err := r.ask(req, "https://"+r.host+req.RequestURI, key)
	if err == nil && answer.StatusCode == http.StatusUnauthorized {
		answer.Body.Close()
		if key, err = r.renew(req.Context(), name, key, answer.Header.Get("WWW-Authenticate")); err != nil {
			return nil, err
		}
		answer, err = r.ask(req, "https://"+r.host+req.RequestURI, key)
	}
	for hops := 0; err == nil && answer.StatusCode >= 300 && answer.StatusCode < 400; hops++ {
		answer.Body.Close()
		var next string
		if next, err = r.storageOf(answer); err == nil && hops == mostHops {
			err = refusal{why: "too many redirects"}
		}
		if err == nil {
			answer, err = r.ask(req, next, "")
		}
	}
	return answer, err
}

func (r *registry) ask(from *http.Request, address, key string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(from.Context(), from.Method, address, nil)
	if err != nil {
		return nil, refusal{why: "an address that cannot be read"}
	}
	for _, header := range []string{"Accept", "Range"} {
		if values := from.Header.Values(header); len(values) > 0 {
			req.Header[header] = values
		}
	}
	req.Header.Set("Accept-Encoding", "identity")
	if key != "" {
		req.Header.Set("Authorization", "Bearer "+key)
	}
	answer, err := r.http.Do(req)
	if err != nil {
		return nil, silent(req.URL.Hostname(), err)
	}
	return answer, nil
}

func silent(host string, err error) refusal {
	if own := (*netguard.Error)(nil); errors.As(err, &own) {
		return refusal{why: own.Error()}
	}
	if untrusted := (*tls.CertificateVerificationError)(nil); errors.As(err, &untrusted) {
		return refusal{why: host + " has a certificate the proxy does not trust", advice: "add the directory of its CA to SSL_CERT_DIR"}
	}
	return refusal{why: host + " does not answer"}
}

func (r *registry) storageOf(answer *http.Response) (string, error) {
	next, err := answer.Location()
	if err != nil {
		return "", refusal{why: "a redirect without a target"}
	}
	host, ok := netguard.Name(strings.TrimSuffix(next.Host, ":443"))
	if next.Scheme != "https" || next.User != nil || !ok {
		return "", refusal{why: "a redirect to something other than a plain https address"}
	}
	if !r.storage[host] {
		return "", refusal{why: "it sends downloads to " + host, advice: "add " + host + " to " + storageHosts}
	}
	return next.String(), nil
}

func (r *registry) known(name string) string {
	r.mu.Lock()
	defer r.mu.Unlock()
	if t := r.tokens[name]; time.Now().Before(t.until) {
		return t.value
	}
	return ""
}

func (r *registry) renew(ctx context.Context, name, rejected, challenge string) (string, error) {
	service, err := r.serviceOf(challenge)
	if err != nil {
		return "", err
	}
	done, err := r.turn(ctx, name)
	if err != nil {
		return "", err
	}
	defer done()
	if newer := r.known(name); newer != "" && newer != rejected {
		return newer, nil
	}
	fresh, err := r.exchange(ctx, name, service)
	if err != nil {
		return "", err
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.tokens) >= mostTokens {
		clear(r.tokens)
	}
	r.tokens[name] = fresh
	return fresh.value, nil
}

func (r *registry) turn(ctx context.Context, name string) (done func(), err error) {
	for {
		r.mu.Lock()
		before := r.renewing[name]
		if before == nil {
			mine := make(chan struct{})
			r.renewing[name] = mine
			r.mu.Unlock()
			return func() {
				r.mu.Lock()
				defer r.mu.Unlock()
				delete(r.renewing, name)
				close(mine)
			}, nil
		}
		r.mu.Unlock()
		select {
		case <-before:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

func (r *registry) serviceOf(challenge string) (string, error) {
	given := map[string]string{}
	for _, m := range parameter.FindAllStringSubmatch(challenge, -1) {
		given[strings.ToLower(m[1])] = escaped.ReplaceAllString(m[2], "$1")
	}
	realm, err := url.Parse(given["realm"])
	if err != nil || !strings.HasPrefix(strings.ToLower(challenge), "bearer ") || realm.Host == "" {
		return "", refusal{why: "it does not name a token service"}
	}
	if realm.String() != r.realm.String() {
		return "", refusal{why: "it names another token service, " + odd.ReplaceAllString(realm.Host, "?"), advice: "check " + tokenRealm}
	}
	return given["service"], nil
}

func (r *registry) exchange(ctx context.Context, name, service string) (token, error) {
	user, password, err := r.readLogin()
	if err != nil {
		return token{}, refusal{why: "the login cannot be read", advice: "check " + loginFile}
	}
	address := *r.realm
	address.RawQuery = url.Values{"service": {service}, "scope": {"repository:" + name + ":pull"}}.Encode()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, address.String(), nil)
	if err != nil {
		return token{}, refusal{why: "an address that cannot be read"}
	}
	req.SetBasicAuth(user, password)
	answer, err := r.http.Do(req)
	if err != nil {
		return token{}, silent(r.realm.Hostname(), err)
	}
	defer answer.Body.Close()
	if answer.StatusCode != http.StatusOK {
		return token{}, refusal{why: fmt.Sprintf("the token service answered %d", answer.StatusCode), advice: "check the login in " + loginFile}
	}
	var given struct {
		Token  string `json:"token"`
		Access string `json:"access_token"`
		Expiry any    `json:"expires_in"`
	}
	if err := json.NewDecoder(io.LimitReader(answer.Body, 64<<10)).Decode(&given); err != nil || given.Token+given.Access == "" {
		return token{}, refusal{why: "the token service gave no token"}
	}
	life := shortToken
	if seconds, ok := given.Expiry.(float64); ok && seconds > 0 {
		life = time.Duration(min(seconds, longToken.Seconds()) * float64(time.Second))
	}
	return token{cmp.Or(given.Token, given.Access), time.Now().Add(life - tokenMargin)}, nil
}
