package chaos

import (
	"net"
	"sync"
	"sync/atomic"
	"testing"
)

type blow int

const (
	pass blow = iota
	before
	after
)

type wire struct {
	target   string
	listener net.Listener
	hit      func(chunk []byte) blow
	mu       sync.Mutex
	links    map[*link]bool
	away     bool
	thaw     chan struct{}
}

type link struct {
	client, server net.Conn
	deaf           atomic.Bool
}

func (l *link) close() {
	l.client.Close()
	l.server.Close()
}

func newWire(t testing.TB, target string, hit func(chunk []byte) blow) *wire {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	w := &wire{target: target, listener: listener, hit: hit, links: map[*link]bool{}}
	t.Cleanup(func() {
		listener.Close()
		w.cut()
	})
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go w.serve(conn)
		}
	}()
	return w
}

func (w *wire) address() string { return w.listener.Addr().String() }

func (w *wire) serve(client net.Conn) {
	w.mu.Lock()
	away := w.away
	w.mu.Unlock()
	if away {
		client.Close()
		return
	}
	server, err := net.Dial("tcp", w.target)
	if err != nil {
		client.Close()
		return
	}
	l := &link{client: client, server: server}
	w.mu.Lock()
	w.links[l] = true
	w.mu.Unlock()
	var both sync.WaitGroup
	both.Go(func() {
		defer l.close()
		w.copy(server, client, func(chunk []byte) bool {
			switch w.hit(chunk) {
			case before:
				return false
			case after:
				l.deaf.Store(true)
			}
			return true
		})
	})
	both.Go(func() {
		defer l.close()
		w.copy(client, server, func([]byte) bool { return !l.deaf.Load() })
	})
	both.Wait()
	w.mu.Lock()
	delete(w.links, l)
	w.mu.Unlock()
}

func (w *wire) copy(to, from net.Conn, goes func(chunk []byte) bool) {
	buffer := make([]byte, 64<<10)
	for {
		n, err := from.Read(buffer)
		if n > 0 {
			w.wait()
			if !goes(buffer[:n]) {
				return
			}
			if _, err := to.Write(buffer[:n]); err != nil {
				return
			}
		}
		if err != nil {
			return
		}
	}
}

func (w *wire) wait() {
	w.mu.Lock()
	thaw := w.thaw
	w.mu.Unlock()
	if thaw != nil {
		<-thaw
	}
}

func (w *wire) freeze() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.thaw == nil {
		w.thaw = make(chan struct{})
	}
}

func (w *wire) release() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.thaw != nil {
		close(w.thaw)
		w.thaw = nil
	}
}

func (w *wire) leave(gone bool) {
	w.mu.Lock()
	w.away = gone
	w.mu.Unlock()
	if gone {
		w.cut()
	}
}

func (w *wire) cut() {
	w.mu.Lock()
	defer w.mu.Unlock()
	for l := range w.links {
		l.close()
	}
}
