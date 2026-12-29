package db_test

import (
	"net"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgproto3"
	"github.com/jackc/pgx/v5/pgxpool"

	"lumi/internal/db"
	"lumi/internal/db/dbtest"
	"lumi/internal/spec"
)

func TestTheDatabaseNoticesAServerThatIsGone(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "OPS-26")
	d := dbtest.New(t)
	var seconds int
	if err := d.QueryRow(t.Context(), `select current_setting('tcp_keepalives_idle')::int + current_setting('tcp_keepalives_interval')::int * current_setting('tcp_keepalives_count')::int
		where 0 not in (current_setting('tcp_keepalives_idle')::int, current_setting('tcp_keepalives_interval')::int, current_setting('tcp_keepalives_count')::int)`).Scan(&seconds); err != nil || seconds > 60 {
		t.Errorf("the database holds the lock of a server that is gone for %d seconds (%v)", seconds, err)
	}
}

func TestOnlyWhatDoesNotAnswerIsSilent(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "RUN-24")
	const first, last = 50 * time.Millisecond, time.Minute
	for name, c := range map[string]struct {
		answer  func(net.Conn)
		connect time.Duration
		silent  bool
	}{
		"the attempt to connect times out first": {func(net.Conn) {}, first, true},
		"the check times out first":              {func(net.Conn) {}, last, true},
		"it closes the connection":               {func(c net.Conn) { c.Close() }, last, false},
		"it answers with an error": {func(c net.Conn) {
			b := pgproto3.NewBackend(c, c)
			b.ReceiveStartupMessage()
			b.Send(&pgproto3.ErrorResponse{Severity: "FATAL", Code: "57P03", Message: "the database system is starting up"})
			b.Flush()
			c.Close()
		}, last, false},
		"it refuses the connection": {nil, last, false},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			listener, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			if c.answer == nil {
				listener.Close()
			} else {
				t.Cleanup(func() { listener.Close() })
				go func() {
					for {
						conn, err := listener.Accept()
						if err != nil {
							return
						}
						t.Cleanup(func() { conn.Close() })
						c.answer(conn)
					}
				}()
			}
			opened, err := db.Open(t.Context(), "postgres://a:b@"+listener.Addr().String()+"/c?sslmode=disable")
			if err != nil {
				t.Fatal(err)
			}
			config := opened.Config()
			opened.Close()
			config.ConnConfig.ConnectTimeout = c.connect
			pool, err := pgxpool.NewWithConfig(t.Context(), config)
			if err != nil {
				t.Fatal(err)
			}
			d := &db.DB{Pool: pool}
			if got := d.Silent(t.Context()); got != c.silent {
				t.Errorf("silent: %v, want %v", got, c.silent)
			}
		})
	}
	if dbtest.New(t).Silent(t.Context()) {
		t.Error("a database that answers is silent")
	}
}
