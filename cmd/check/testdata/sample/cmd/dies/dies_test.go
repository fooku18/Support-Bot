package dies

import (
	"testing"
	"time"
)

func TestDies(*testing.T) {
	go panic("the reason")
	time.Sleep(time.Minute)
}
