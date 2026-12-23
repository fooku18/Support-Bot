package races

import "testing"

func TestRaces(t *testing.T) {
	n, done := 0, make(chan bool)
	go func() {
		n++
		close(done)
	}()
	n++
	<-done
	for range 100 {
		t.Log("more than the gate shows of one test")
	}
}
