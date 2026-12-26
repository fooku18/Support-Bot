package patience

import (
	"os"
	"time"
)

func For(usual time.Duration) time.Duration {
	if limit, err := time.ParseDuration(os.Getenv("LUMI_TEST_PATIENCE")); err == nil {
		return limit
	}
	return usual
}
