package app

import (
	"context"
	"crypto/tls"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"lumi/internal/spec"
)

type line struct {
	net.Conn
	dead atomic.Bool
}

func (l *line) Read(p []byte) (int, error) {
	for {
		if n, err := l.Conn.Read(p); err != nil || !l.dead.Load() {
			return n, err
		}
	}
}

func TestADeadConnectionIsReplaced(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPS-31")
	for name, open := range map[string]func() *http.Client{"known hosts": httpClient, "hosts somebody else chose": Config{}.Outside} {
		synctest.Test(t, func(t *testing.T) {
			server := httptest.NewTestServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, r.Proto) }))
			server.EnableHTTP2 = true
			network := server.Client().Transport.(*http.Transport)
			client := open()
			defer client.CloseIdleConnections()
			own := client.Transport.(*http.Transport)
			var newest *line
			own.TLSClientConfig = &tls.Config{InsecureSkipVerify: true}
			own.DialContext = func(ctx context.Context, kind, address string) (net.Conn, error) {
				conn, err := network.DialTLSContext(ctx, kind, address)
				if err != nil {
					return nil, err
				}
				newest = &line{Conn: conn.(*tls.Conn).NetConn()}
				return newest, nil
			}
			ask := func() error {
				ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
				defer cancel()
				r, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://example.com/", nil)
				if err != nil {
					t.Fatal(err)
				}
				answer, err := client.Do(r)
				if err != nil {
					return err
				}
				defer answer.Body.Close()
				if said, err := io.ReadAll(answer.Body); err != nil || string(said) != "HTTP/2.0" {
					t.Fatalf("%s: %q, %v", name, said, err)
				}
				return nil
			}
			if err := ask(); err != nil {
				t.Fatalf("%s: %v", name, err)
			}
			newest.dead.Store(true)
			start, failed := time.Now(), 0
			for ask() != nil {
				if failed++; failed == 10 {
					t.Fatalf("%s: no request got through in %s", name, time.Since(start))
				}
			}
			if took := time.Since(start); took != 30*time.Second {
				t.Errorf("%s: a new connection after %s and %d requests", name, took, failed)
			}
		})
	}
}
