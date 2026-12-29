package egress

import (
	"context"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"net"
	"net/http"
	"net/http/httputil"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"lumi/internal/netguard"
)

type Proxy struct {
	config           Config
	limits           Limits
	public, internal *netguard.Dialer
	log              *slog.Logger
	plain            map[bool]http.RoundTripper
	roots            *x509.CertPool
}

func New(c Config, log *slog.Logger) *Proxy {
	return &Proxy{config: c, limits: Standard, public: &netguard.Dialer{}, internal: &netguard.Dialer{Internal: true}, log: log}
}

func (p *Proxy) Serve(ctx context.Context, listener net.Listener) error {
	p.plain = map[bool]http.RoundTripper{}
	for internal, dialer := range map[bool]*netguard.Dialer{false: p.public, true: p.internal} {
		dialer.Within, dialer.Connect = p.limits.Reach, bounded(dialer.Connect)
		transport := dialer.Transport()
		transport.DisableCompression = true
		p.plain[internal] = transport
	}
	if images := p.config.registry; images != nil {
		images.prepare(ctx, p.internal, p.roots, p.log)
		go images.serve(ctx, p.limits)
	}
	server := &http.Server{
		Handler: p, ReadHeaderTimeout: p.limits.Header, IdleTimeout: time.Minute, MaxHeaderBytes: 64 << 10,
		ConnContext: func(ctx context.Context, c net.Conn) context.Context { return bound(ctx, c.(*conn)) },
		ErrorLog:    slog.NewLogLogger(p.log.Handler(), slog.LevelWarn),
	}
	defer context.AfterFunc(ctx, func() { server.Close() })()
	p.log.Info("listening", "address", listener.Addr().String(), "hosts", p.listed(false), "internal_hosts", p.listed(true), "registry", p.registryName())
	err := server.Serve(&gate{Listener: listener, limits: p.limits, held: map[string]int{}})
	if ctx.Err() != nil {
		return nil
	}
	return err
}

func (p *Proxy) listed(internal bool) []string {
	out := []string{}
	for t, own := range p.config.hosts {
		if own == internal {
			out = append(out, t.String())
		}
	}
	slices.Sort(out)
	return out
}

func (p *Proxy) registryName() string {
	if p.config.registry == nil {
		return ""
	}
	return p.config.registry.host
}

type refusal struct {
	status      int
	why, advice string
}

func (n refusal) Error() string { return n.why }

func (p *Proxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodGet && r.RequestURI == "/livez" {
		w.WriteHeader(http.StatusOK)
		return
	}
	t, err := p.admit(r)
	if err != nil {
		p.refuse(w, r, t, err)
		return
	}
	if r.Method != http.MethodConnect {
		p.forward(w, r, t)
		return
	}
	if p.pulls(r, t) {
		if client, err := takeOver(w); err == nil {
			io.WriteString(client, established)
			p.config.registry.hand(client)
		}
		return
	}
	p.tunnel(w, r, t)
}

const established = "HTTP/1.1 200 Connection Established\r\n\r\n"

func (p *Proxy) pulls(r *http.Request, t target) bool {
	return p.config.registry != nil && r.Method == http.MethodConnect && t == target{p.config.registry.host, 443}
}

var authority = regexp.MustCompile(`^(\[[^\[\]/\s]+\]|[^:/\s\[\]]+):([0-9]{1,5})$`)

func (p *Proxy) admit(r *http.Request) (target, error) {
	asked := r.RequestURI
	if r.Method != http.MethodConnect {
		if r.URL.Scheme != "http" || r.URL.Host == "" {
			return target{}, refusal{status: http.StatusBadRequest, why: "this is a proxy: ask for http:// addresses in full, and for https:// with CONNECT"}
		}
		if asked = r.URL.Host; r.URL.Port() == "" {
			asked = strings.TrimSuffix(asked, ":") + ":80"
		}
	}
	parts := authority.FindStringSubmatch(asked)
	if parts == nil {
		return target{host: asked}, refusal{status: http.StatusBadRequest, why: "not a host name with a port"}
	}
	port, err := strconv.ParseUint(parts[2], 10, 16)
	if err != nil || port == 0 {
		return target{host: parts[1]}, refusal{status: http.StatusBadRequest, why: "not a host name with a port"}
	}
	host, ok := netguard.Name(parts[1])
	t := target{host, uint16(port)}
	if over := r.Context().Value(connection{}).(*conn).over; over != "" {
		return t, refusal{status: http.StatusServiceUnavailable, why: over}
	}
	if !ok {
		return t, refusal{status: http.StatusForbidden, why: "not a host name"}
	}
	if _, listed := p.config.hosts[t]; listed || p.pulls(r, t) {
		return t, nil
	}
	advice := fmt.Sprintf("add %s to %s", t, publicHosts)
	if ports := p.portsOf(host); ports != "" {
		return t, refusal{http.StatusForbidden, "the sandbox egress allowlist has this host on port " + ports + " only", advice}
	}
	return t, refusal{http.StatusForbidden, "the host is not on the sandbox egress allowlist", advice}
}

func (p *Proxy) portsOf(host string) string {
	var ports []string
	for _, t := range slices.SortedFunc(maps.Keys(p.config.hosts), func(a, b target) int { return int(a.port) - int(b.port) }) {
		if t.host == host {
			ports = append(ports, strconv.Itoa(int(t.port)))
		}
	}
	return strings.Join(ports, ", ")
}

func (p *Proxy) dialer(t target) *netguard.Dialer {
	if p.config.hosts[t] {
		return p.internal
	}
	return p.public
}

func (p *Proxy) tunnel(w http.ResponseWriter, r *http.Request, t target) {
	start := time.Now()
	upstream, err := p.dialer(t).DialContext(r.Context(), "tcp", t.String())
	if err != nil {
		p.refuse(w, r, t, err)
		return
	}
	defer upstream.Close()
	client, err := takeOver(w)
	if err != nil {
		return
	}
	defer client.Close()
	defer context.AfterFunc(client.alive, func() { upstream.Close() })()
	io.WriteString(client, established)
	if t.port == 443 {
		if name, spoke := client.greeting(); spoke && !names(name, t.host) {
			p.astray(client, t, name)
			return
		}
	}
	var both sync.WaitGroup
	both.Go(func() { pass(upstream, client) })
	both.Go(func() { pass(client, upstream) })
	both.Wait()
	ended := "done"
	if why := client.ended.Load(); why != nil {
		ended = *why
	}
	p.log.Info("tunnel", "host", t.host, "port", t.port, "sandbox", client.sandbox, "sent", client.sent.Load(), "received", client.received.Load(), "ms", time.Since(start).Milliseconds(), "end", ended)
}

func names(given, host string) bool {
	name, ok := netguard.Name(given)
	return ok && name == host
}

const unrecognizedName = "\x15\x03\x03\x00\x02\x02\x70"

func (p *Proxy) astray(client *taken, t target, name string) {
	why, advice := "the tunnel does not begin with TLS for this host", ""
	if other, ok := netguard.Name(name); ok {
		why, advice = "the tunnel is used for another host, "+other, fmt.Sprintf("add %s:443 to %s", other, publicHosts)
	}
	p.log.Warn("egress denied", "host", t.host, "port", t.port, "sandbox", client.sandbox, "reason", why, "advice", advice)
	client.say(unrecognizedName)
}

func pass(to, from net.Conn) {
	if _, err := io.Copy(to, from); err != nil {
		to.Close()
		from.Close()
		return
	}
	closeWrite(to)
}

func (p *Proxy) forward(w http.ResponseWriter, r *http.Request, t target) {
	r.Header.Del("Upgrade")
	status := 0
	(&httputil.ReverseProxy{
		Transport: p.plain[p.config.hosts[t]],
		Rewrite: func(out *httputil.ProxyRequest) {
			out.Out.URL.Host = t.String()
			out.Out.URL.RawQuery = out.In.URL.RawQuery
			out.Out.Host = strings.TrimSuffix(t.String(), ":80")
		},
		ModifyResponse: func(answer *http.Response) error {
			status = answer.StatusCode
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) { p.refuse(w, r, t, err) },
		ErrorLog:     slog.NewLogLogger(p.log.Handler(), slog.LevelDebug),
	}).ServeHTTP(w, r)
	if status != 0 {
		p.log.Info("request", "host", t.host, "port", t.port, "sandbox", sandboxOf(r.RemoteAddr), "status", status)
	}
}

func explain(t target, err error) refusal {
	if own := (refusal{}); errors.As(err, &own) {
		return own
	}
	reason := netguard.Unreachable
	if guarded := (*netguard.Error)(nil); errors.As(err, &guarded) {
		reason = guarded.Reason
	} else if late, ok := err.(net.Error); ok && late.Timeout() {
		reason = netguard.Slow
	}
	switch reason {
	case netguard.Private:
		return refusal{http.StatusForbidden, "the host resolves to a private address", fmt.Sprintf("add %s to %s if the host is your own", t, internalHosts)}
	case netguard.Unresolved:
		return refusal{status: http.StatusBadGateway, why: "the host does not resolve"}
	case netguard.Slow:
		return refusal{status: http.StatusGatewayTimeout, why: "the host does not answer in time"}
	case netguard.Unreachable:
		return refusal{status: http.StatusBadGateway, why: "the host is unreachable"}
	}
	return refusal{status: http.StatusForbidden, why: "the host resolves to an address nothing may connect to"}
}

var odd = regexp.MustCompile(`[^a-zA-Z0-9.:\[\]_-]`)

func (p *Proxy) refuse(w http.ResponseWriter, r *http.Request, t target, err error) {
	if r.Context().Err() != nil {
		return
	}
	no := explain(t, err)
	verb := "denied"
	if no.status >= http.StatusInternalServerError {
		verb = "failed"
	}
	logged := t.host
	if odd.MatchString(logged) || len(logged) > 260 {
		logged, t.host = "", odd.ReplaceAllString(t.host[:min(len(t.host), 260)], "?")
	}
	p.log.Warn("egress "+verb, "host", logged, "port", t.port, "sandbox", sandboxOf(r.RemoteAddr), "reason", no.why, "advice", no.advice)
	client, err := takeOver(w)
	if err != nil {
		return
	}
	phrase, body := "egress "+verb, "egress "+verb+": "
	if t.port != 0 {
		phrase, body = phrase+" "+t.String(), body+t.String()+": "
	}
	body += no.why
	if no.advice != "" {
		body += "; an operator can " + no.advice
	}
	body += "\n"
	head := fmt.Sprintf("HTTP/1.1 %d %s (%s)\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: %d\r\n\r\n", no.status, http.StatusText(no.status), phrase, len(body))
	if r.Method == http.MethodHead {
		body = ""
	}
	client.say(head + body)
}
