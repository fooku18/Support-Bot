package egress

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"net"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"lumi/e2e/fakedns"
	"lumi/e2e/mitm"
	"lumi/e2e/patience"
)

const (
	filesAt    = "93.184.216.34"
	packagesAt = "93.184.216.35"
	registryAt = "10.20.0.7"
	tokensAt   = "10.20.0.8"
	storageAt  = "93.184.216.36"
	strangerAt = "93.184.216.66"
)

type internet struct {
	*fakedns.Server
	t      testing.TB
	ca     *mitm.Proxy
	mu     sync.Mutex
	at     map[string]string
	dialed []string
	made   []net.Conn
	closed chan struct{}
}

type watched struct {
	net.Conn
	once   sync.Once
	closed chan struct{}
}

func (w *watched) Close() error {
	w.once.Do(func() { close(w.closed) })
	return w.Conn.Close()
}

func newInternet(t testing.TB) *internet {
	t.Helper()
	names, err := fakedns.Start()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(names.Close)
	ca, err := mitm.Start("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(ca.Close)
	return &internet{Server: names, t: t, ca: ca, at: map[string]string{}}
}

func (i *internet) connect(ctx context.Context, network, address string) (net.Conn, error) {
	i.mu.Lock()
	i.dialed = append(i.dialed, address)
	local := i.at[address]
	i.mu.Unlock()
	if local == "" {
		return nil, errors.New("nobody listens at " + address)
	}
	c, err := new(net.Dialer).DialContext(ctx, network, local)
	if err != nil {
		return nil, err
	}
	if i.closed != nil {
		return &watched{Conn: c, closed: i.closed}, nil
	}
	i.mu.Lock()
	defer i.mu.Unlock()
	i.made = append(i.made, c)
	return c, nil
}

func (i *internet) reached() []string {
	i.mu.Lock()
	defer i.mu.Unlock()
	return slices.Clone(i.dialed)
}

func (i *internet) listen(address string) net.Listener {
	i.t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		i.t.Fatal(err)
	}
	i.t.Cleanup(func() { l.Close() })
	i.mu.Lock()
	defer i.mu.Unlock()
	i.at[address] = l.Addr().String()
	return lean{l}
}

type lean struct{ net.Listener }

func (l lean) Accept() (net.Conn, error) {
	c, err := l.Listener.Accept()
	if err == nil {
		c.(*net.TCPConn).SetWriteBuffer(128 << 10)
		c.(*net.TCPConn).SetReadBuffer(128 << 10)
	}
	return c, err
}

func (i *internet) site(address string, h http.HandlerFunc) {
	i.t.Helper()
	l := i.listen(address)
	server := &http.Server{Handler: h, ErrorLog: slog.NewLogLogger(slog.DiscardHandler, slog.LevelError)}
	i.t.Cleanup(func() { server.Close() })
	if strings.HasSuffix(address, ":80") {
		go server.Serve(l)
		return
	}
	server.TLSConfig = &tls.Config{GetCertificate: func(hello *tls.ClientHelloInfo) (*tls.Certificate, error) { return i.ca.Certificate(hello.ServerName) }}
	go server.ServeTLS(l, "", "")
}

func (i *internet) roots() *x509.CertPool {
	pool := x509.NewCertPool()
	pool.AppendCertsFromPEM(i.ca.CA())
	return pool
}

type journal struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (j *journal) Write(p []byte) (int, error) {
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.b.Write(p)
}

func (j *journal) String() string {
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.b.String()
}

type line map[string]any

func (j *journal) lines(message string) []line {
	var out []line
	for text := range strings.Lines(j.String()) {
		var l line
		if json.Unmarshal([]byte(text), &l) == nil && l["msg"] == message {
			out = append(out, l)
		}
	}
	return out
}

type bench struct {
	*internet
	address string
	log     *journal
	proxy   *Proxy
}

func start(i *internet, env map[string]string, change ...func(*Limits)) *bench {
	i.t.Helper()
	config, err := ReadConfig(func(name string) string { return env[name] })
	if err != nil {
		i.t.Fatal(err)
	}
	b := &bench{internet: i, log: &journal{}}
	b.proxy = New(config, slog.New(slog.NewJSONHandler(b.log, nil)))
	b.proxy.public.Resolver, b.proxy.public.Connect = i.Resolver(), i.connect
	b.proxy.internal.Resolver, b.proxy.internal.Connect = i.Resolver(), i.connect
	b.proxy.roots = i.roots()
	for _, c := range change {
		c(&b.proxy.limits)
	}
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		i.t.Fatal(err)
	}
	b.address = l.Addr().String()
	ctx, stop := context.WithCancel(context.Background())
	ended := make(chan error, 1)
	go func() { ended <- b.proxy.Serve(ctx, l) }()
	i.t.Cleanup(func() {
		stop()
		if err := <-ended; err != nil {
			i.t.Error(err)
		}
		if i.t.Failed() {
			i.t.Logf("log of the proxy:\n%s", b.log)
		}
	})
	return b
}

func hosts(list string) map[string]string { return map[string]string{"EGRESS_HOSTS": list} }

type socket struct {
	*net.TCPConn
	in *bufio.Reader
	t  testing.TB
}

func (b *bench) dial() *socket {
	b.t.Helper()
	c, err := net.Dial("tcp", b.address)
	if err != nil {
		b.t.Fatal(err)
	}
	b.t.Cleanup(func() { c.Close() })
	c.SetDeadline(time.Now().Add(patience.For(15 * time.Second)))
	return &socket{c.(*net.TCPConn), bufio.NewReader(c), b.t}
}

func (s *socket) send(text string) *socket {
	s.t.Helper()
	if _, err := io.WriteString(s, text); err != nil {
		s.t.Fatal(err)
	}
	return s
}

func (s *socket) answer() (status, body string) {
	s.t.Helper()
	answer, err := http.ReadResponse(s.in, nil)
	if err != nil {
		return err.Error(), ""
	}
	if strings.HasSuffix(answer.Status, "Connection Established") {
		return answer.Status, ""
	}
	text, err := io.ReadAll(answer.Body)
	if err != nil {
		s.t.Errorf("the answer broke off: %v", err)
	}
	return answer.Status, string(text)
}

func (b *bench) connectTo(target string) (*socket, string, string) {
	b.t.Helper()
	s := b.dial().send("CONNECT " + target + " HTTP/1.1\r\nHost: elsewhere.example.com:443\r\n\r\n")
	status, body := s.answer()
	return s, status, body
}

func (b *bench) client() *http.Client {
	transport := &http.Transport{
		Proxy:           http.ProxyURL(mustURL("http://" + b.address)),
		TLSClientConfig: &tls.Config{RootCAs: b.roots()},
	}
	b.t.Cleanup(transport.CloseIdleConnections)
	return &http.Client{Transport: transport, Timeout: patience.For(20 * time.Second)}
}

func (b *bench) get(address string) (int, string, error) {
	answer, err := b.client().Get(address)
	if err != nil {
		return 0, "", err
	}
	defer answer.Body.Close()
	body, err := io.ReadAll(answer.Body)
	return answer.StatusCode, string(body), err
}

func (b *bench) await(what string, done func() bool) {
	b.t.Helper()
	deadline := time.Now().Add(patience.For(10 * time.Second))
	for !done() {
		if time.Now().After(deadline) {
			b.t.Fatalf("waited in vain for: %s", what)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func with(base map[string]string, name, value string) map[string]string {
	out := maps.Clone(base)
	out[name] = value
	return out
}

func echo(w http.ResponseWriter, r *http.Request) { fmt.Fprintf(w, "%s says hello", r.Host) }
