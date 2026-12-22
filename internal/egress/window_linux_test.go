package egress

import (
	"net"
	"syscall"
	"testing"

	"lumi/internal/spec"
)

func window(t *testing.T, c net.Conn) (size int) {
	raw, err := c.(*net.TCPConn).SyscallConn()
	if err != nil {
		t.Fatal(err)
	}
	raw.Control(func(fd uintptr) { size, err = syscall.GetsockoptInt(int(fd), syscall.SOL_SOCKET, syscall.SO_RCVBUF) })
	if err != nil {
		t.Fatal(err)
	}
	return size
}

func TestOnlySomeConnectionsMayGrow(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "EGR-25")
	i := files(t)
	i.listen(filesAt + ":8443")
	b := start(i, hosts("files.example.com:8443"))
	untouched, err := net.Dial("tcp", b.address)
	if err != nil {
		t.Fatal(err)
	}
	grows := window(t, untouched)
	untouched.Close()
	for n := range 40 {
		_, status, body := b.connectTo("files.example.com:8443")
		if status != "200 Connection Established" {
			t.Fatal(status, body)
		}
		i.mu.Lock()
		size := window(t, i.made[n])
		i.mu.Unlock()
		if n < 31 && size != grows {
			t.Errorf("connection %d has a fixed window of %d", n+1, size)
		}
		if n >= 32 && (size == grows || size > 512<<10) {
			t.Errorf("connection %d has a window of %d, which may grow", n+1, size)
		}
	}
}
