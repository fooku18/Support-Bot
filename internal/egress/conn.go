package egress

import (
	"bytes"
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

type gate struct {
	net.Listener
	limits Limits
	mu     sync.Mutex
	held   map[string]int
	total  int
}

func (g *gate) Accept() (net.Conn, error) {
	for {
		raw, err := g.Listener.Accept()
		if err != nil {
			return nil, err
		}
		if c := g.admit(raw); c != nil {
			return c, nil
		}
		raw.Close()
	}
}

func (g *gate) admit(raw net.Conn) *conn {
	c := &conn{Conn: raw, sandbox: sandboxOf(raw.RemoteAddr().String()), limits: g.limits}
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.held[c.sandbox] >= 2*g.limits.PerSandbox {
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
	limits         Limits
	release        func()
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
		c.idle.Stop()
		c.life.Stop()
	})
	return err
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
