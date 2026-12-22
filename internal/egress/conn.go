package egress

import (
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"sync"
	"sync/atomic"
	"time"

	"lumi/internal/netguard"
)

type Limits struct {
	PerSandbox, Total int
	Idle, Life        time.Duration
	Header, Reach     time.Duration
	Bytes             int64
}

var Standard = Limits{PerSandbox: 256, Total: 1024, Idle: 10 * time.Minute, Life: 6 * time.Hour, Header: 10 * time.Second, Reach: netguard.Patience, Bytes: 16 << 30}

const (
	fromHosts = 256 << 10
	elsewhere = 64 << 10
	mostWide  = 32
)

type dialing func(ctx context.Context, network, address string) (net.Conn, error)

func bounded(connect dialing) dialing {
	if connect == nil {
		connect = new(net.Dialer).DialContext
	}
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		c, err := connect(ctx, network, address)
		if err != nil {
			return nil, err
		}
		if own, ok := ctx.Value(connection{}).(*conn); ok && own.wide {
			buffers(c, 0)
		} else {
			buffers(c, fromHosts)
		}
		return c, nil
	}
}

func buffers(c net.Conn, in int) {
	if own, ok := c.(interface {
		SetReadBuffer(int) error
		SetWriteBuffer(int) error
	}); ok {
		if in > 0 {
			own.SetReadBuffer(in)
		}
		own.SetWriteBuffer(elsewhere)
	}
}

type gate struct {
	net.Listener
	limits Limits
	mu     sync.Mutex
	held   map[string]int
	total  int
	open   int
}

func (g *gate) Accept() (net.Conn, error) {
	for {
		raw, err := g.Listener.Accept()
		if err != nil {
			return nil, err
		}
		if c := g.admit(raw); c != nil {
			buffers(raw, elsewhere)
			return c, nil
		}
		raw.Close()
	}
}

func (g *gate) admit(raw net.Conn) *conn {
	c := &conn{Conn: raw, sandbox: sandboxOf(raw.RemoteAddr().String()), limits: g.limits}
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.held[c.sandbox] >= 2*g.limits.PerSandbox || g.open >= 2*g.limits.Total {
		return nil
	}
	switch {
	case g.held[c.sandbox] >= g.limits.PerSandbox:
		c.over = "too many open connections from this sandbox"
	case g.total >= g.limits.Total:
		c.over = "too many open connections in total"
	default:
		g.total++
	}
	g.held[c.sandbox]++
	g.open++
	c.wide = g.open <= mostWide
	c.alive, c.finish = context.WithCancel(context.Background())
	c.release = func() { g.release(c) }
	c.idle = time.AfterFunc(g.limits.Idle, func() { c.end("idle") })
	c.life = time.AfterFunc(g.limits.Life, func() { c.end("open for too long") })
	return c
}

func (g *gate) release(c *conn) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.held[c.sandbox]--; g.held[c.sandbox] == 0 {
		delete(g.held, c.sandbox)
	}
	g.open--
	if c.over == "" {
		g.total--
	}
}

func sandboxOf(remote string) string {
	if from, err := netip.ParseAddrPort(remote); err == nil {
		return from.Addr().Unmap().String()
	}
	return remote
}

type conn struct {
	net.Conn
	sandbox, over  string
	wide           bool
	limits         Limits
	release        func()
	alive          context.Context
	finish         context.CancelFunc
	idle, life     *time.Timer
	sent, received atomic.Int64
	ended          atomic.Pointer[string]
	closing        sync.Once
}

func (c *conn) Read(b []byte) (int, error) {
	n, err := c.Conn.Read(b)
	c.passed(&c.sent, n)
	return n, err
}

func (c *conn) Write(b []byte) (int, error) {
	n, err := c.Conn.Write(b)
	c.passed(&c.received, n)
	return n, err
}

func (c *conn) passed(count *atomic.Int64, n int) {
	if n <= 0 {
		return
	}
	count.Add(int64(n))
	c.idle.Reset(c.limits.Idle)
	if c.sent.Load()+c.received.Load() > c.limits.Bytes {
		c.end("too many bytes")
	}
}

func (c *conn) end(why string) {
	c.ended.CompareAndSwap(nil, &why)
	c.Close()
}

func (c *conn) Close() error {
	err := net.ErrClosed
	c.closing.Do(func() {
		err = c.Conn.Close()
		c.release()
		c.finish()
		c.idle.Stop()
		c.life.Stop()
	})
	return err
}

type connection struct{}

func bound(ctx context.Context, c *conn) context.Context {
	ctx, end := context.WithCancel(ctx)
	context.AfterFunc(c.alive, end)
	return context.WithValue(ctx, connection{}, c)
}

func (c *conn) CloseWrite() error { return closeWrite(c.Conn) }

func closeWrite(c net.Conn) error {
	if half, ok := c.(interface{ CloseWrite() error }); ok {
		return half.CloseWrite()
	}
	return errors.ErrUnsupported
}

type taken struct {
	*conn
	rest io.Reader
}

func (t *taken) Read(b []byte) (int, error) { return t.rest.Read(b) }

func (t *taken) say(last string) {
	defer t.Close()
	t.SetDeadline(time.Now().Add(time.Second))
	io.WriteString(t, last)
	t.CloseWrite()
	io.Copy(io.Discard, t)
}

type overheard struct {
	net.Conn
	said io.Reader
}

func (o overheard) Read(b []byte) (int, error)  { return o.said.Read(b) }
func (o overheard) Write(b []byte) (int, error) { return len(b), nil }

func (t *taken) greeting() (name string, spoke bool) {
	var heard bytes.Buffer
	tls.Server(overheard{t, io.TeeReader(t.rest, &heard)}, &tls.Config{GetConfigForClient: func(hello *tls.ClientHelloInfo) (*tls.Config, error) {
		name = hello.ServerName
		return nil, errors.New("the name is all there is to know")
	}}).Handshake()
	spoke = heard.Len() > 0
	t.rest = io.MultiReader(&heard, t.rest)
	return name, spoke
}

func takeOver(w http.ResponseWriter) (*taken, error) {
	raw, buffered, err := http.NewResponseController(w).Hijack()
	if err != nil {
		return nil, err
	}
	own, ok := raw.(*conn)
	if !ok {
		raw.Close()
		return nil, errors.ErrUnsupported
	}
	early, _ := buffered.Reader.Peek(buffered.Reader.Buffered())
	return &taken{own, io.MultiReader(bytes.NewReader(bytes.Clone(early)), own)}, own.SetDeadline(time.Time{})
}
