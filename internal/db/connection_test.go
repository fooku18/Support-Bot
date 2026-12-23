package db_test

import (
	"testing"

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
