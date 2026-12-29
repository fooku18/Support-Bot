//go:build !linux

package patience

import "time"

func Work(do func()) time.Duration {
	start := time.Now()
	do()
	return time.Since(start)
}
