package panics

import "testing"

func TestPanics(t *testing.T) {
	t.Run("inside", func(*testing.T) { panic("the reason") })
}
