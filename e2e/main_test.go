package e2e

import (
	"flag"
	"testing"
)

func TestMain(m *testing.M) {
	const theseMostlyWait = "14"
	flag.Parse()
	flag.Set("test.parallel", theseMostlyWait)
	m.Run()
}
