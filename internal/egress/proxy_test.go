package egress

import (
	"bufio"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"runtime"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"lumi/e2e/patience"
	"lumi/internal/spec"
)

func mustURL(address string) *url.URL {
	u, err := url.Parse(address)
	if err != nil {
		panic(err)
	}
	return u
}

func files(t *testing.T) *internet {
	i := newInternet(t)
	i.Point("files.example.com", filesAt)
	i.Point("other.example.com", strangerAt)
	i.site(filesAt+":443", echo)
	i.site(filesAt+":80", echo)
	i.site(strangerAt+":80", echo)
	i.site(strangerAt+":443", echo)
	return i
}

func TestOnlyListedHosts(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "EGR-1", "EGR-2", "EGR-4", "EGR-16", "EGR-17")
	b := start(files(t), hosts("Files.example.com. , files.example.com:80 files.example.com:8443"))
	for _, address := range []string{"https://files.example.com/a?b=c", "http://files.example.com/a", "http://files.example.com:80/a"} {
		if status, body, err := b.get(address); err != nil || status != 200 || !strings.HasPrefix(body, "files.example.com") {
			t.Errorf("%s: %d %q %v", address, status, body, err)
		}
	}
	asked := len(b.Asked())
	const off, ports = "the host is not on the sandbox egress allowlist", "the sandbox egress allowlist has this host on port 80, 443, 8443 only"
	refused := 0
	for _, c := range []struct{ target, why string }{
		{"other.example.com:443", off}, {"other.example.com:80", off}, {"www.files.example.com:443", off}, {"example.com:443", off},
		{"files.example.com:22", ports}, {"files.example.com:444", ports}, {"secret-0123.files.example.com:443", off},
	} {
		_, status, body := b.connectTo(c.target)
		if status != "403 Forbidden (egress denied "+c.target+")" {
			t.Errorf("%s: status %q", c.target, status)
		}
		if want := fmt.Sprintf("egress denied: %s: %s; an operator can add %s to EGRESS_HOSTS\n", c.target, c.why, c.target); body != want {
			t.Errorf("%s: the tool reads %q, not %q", c.target, body, want)
		}
		refused++
		lines := b.log.lines("egress denied")
		if len(lines) != refused {
			t.Fatalf("%d lines for %d refusals", len(lines), refused)
		}
		host, port, _ := net.SplitHostPort(c.target)
		if l := lines[refused-1]; l["host"] != host || fmt.Sprint(l["port"]) != port || l["sandbox"] != "127.0.0.1" || l["reason"] != c.why || l["advice"] != "add "+c.target+" to EGRESS_HOSTS" {
			t.Errorf("%s: logged %v", c.target, l)
		}
	}
	status, body, err := b.get("http://other.example.com/path-0123?key=query-0123")
	if err != nil || status != 403 || !strings.HasPrefix(body, "egress denied: other.example.com:80: "+off) {
		t.Errorf("plain HTTP: %d %q %v", status, body, err)
	}
	if now := b.Asked(); len(now) != asked {
		t.Errorf("refused names were looked up: %v", now[asked:])
	}
}

func TestTheLogHoldsNoContent(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "EGR-17")
	b := start(files(t), hosts("files.example.com:80, files.example.com, gone.example.com:80"))
	secrets := "GET %s HTTP/1.1\r\nHost: x\r\nProxy-Authorization: Basic aGVhZGVyLTAxMjM=\r\nAuthorization: Bearer header-0123\r\nCookie: a=header-0123\r\nConnection: close\r\n\r\n"
	for _, address := range []string{
		"http://files.example.com/path-0123?key=query-0123", "http://other.example.com/path-0123?key=query-0123", "http://user:userinfo-0123@files.example.com/path-0123",
		"http://gone.example.com/path-0123?key=query-0123", "https://files.example.com/path-0123?key=query-0123", "/path-0123?key=query-0123",
	} {
		s := b.dial().send(fmt.Sprintf(secrets, address))
		io.Copy(io.Discard, s.in)
	}
	for _, target := range []string{"files.example.com/path-0123:443", "files.example.com:443/path-0123", "files.example.com:443?query-0123", "files.example.com", "path-0123@files.example.com:443"} {
		if _, status, _ := b.connectTo(target); !strings.HasPrefix(status, "400 ") && !strings.HasPrefix(status, "403 ") {
			t.Errorf("CONNECT %s: %s", target, status)
		}
	}
	if _, body, err := b.get("https://files.example.com/path-0123"); err != nil {
		t.Error(body, err)
	}
	b.client().CloseIdleConnections()
	for _, secret := range []string{"query-0123", "header-0123", "aGVhZGVyLTAxMjM", "userinfo-0123", "/path-0123"} {
		if strings.Contains(b.log.String(), secret) {
			t.Errorf("the log holds %q", secret)
		}
	}
	if len(b.log.lines("request")) != 2 {
		t.Error("the requests that were passed on are not in the log")
	}
}

func TestFormsOfAHost(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "EGR-3")
	i := files(t)
	i.Point("127.1", filesAt)
	i.Point("0x7f.1", filesAt)
	b := start(i, hosts("files.example.com, files.example.com:80"))
	for _, target := range []string{"files.example.com:443", "FILES.example.COM:443", "files.example.com.:443"} {
		if _, status, body := b.connectTo(target); status != "200 Connection Established" {
			t.Errorf("%s: %s %s", target, status, body)
		}
	}
	for _, target := range []string{
		"93.184.216.34:443", "127.0.0.1:443", "[::1]:443", "[::ffff:93.184.216.34]:443", "2130706433:443", "0x7f000001:443", "0x7f.1:443", "127.1:443", "0177.0.0.1:443",
		"files.example.com..:443", "ｆiles.example.com:443", "files。example.com:443", "bücher.example.com:443",
	} {
		_, status, body := b.connectTo(target)
		if !strings.HasPrefix(status, "403 Forbidden (egress denied ") || !strings.HasSuffix(body, ": not a host name\n") {
			t.Errorf("%s: %s %s", target, status, body)
		}
	}
	for _, target := range []string{"files.example.com", "files.example.com:", "files.example.com:0", "files.example.com:65536", ":443", "http://files.example.com/", "files.example.com:443:443"} {
		if _, status, body := b.connectTo(target); !strings.HasPrefix(status, "400 ") {
			t.Errorf("%s: %s %s", target, status, body)
		}
	}
	for _, target := range []string{"files.example.com:99999", "127.0.0.1:22"} {
		s := b.dial().send("GET http://" + target + "/ HTTP/1.1\r\nHost: files.example.com\r\n\r\n")
		if status, _ := s.answer(); !strings.HasPrefix(status, "400 ") && !strings.HasPrefix(status, "403 ") {
			t.Errorf("GET %s: %s", target, status)
		}
	}
	if got := b.reached(); len(got) != 3 {
		t.Errorf("connections were made to %v", got)
	}
}

func TestListedHostsThatPointInside(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "EGR-5", "EGR-6", "EGR-16")
	i := newInternet(t)
	points := map[string][]string{
		"private.example.com": {"10.0.0.5"}, "mixed.example.com": {filesAt, "192.168.0.5"}, "mapped.example.com": {"::ffff:10.0.0.5"}, "nat.example.com": {"64:ff9b::a00:5"}, "unique.example.com": {"fd12:3456::5"},
		"loop.example.com": {"127.0.0.1"}, "loop6.example.com": {"::1"}, "maploop.example.com": {"::ffff:127.0.0.1"}, "zero.example.com": {"0.0.0.0"},
		"link.example.com": {"169.254.169.254"}, "link6.example.com": {"fe80::1"}, "aws6.example.com": {"fd00:ec2::254"}, "azure.example.com": {"168.63.129.16"}, "alibaba.example.com": {"100.100.100.200"},
	}
	own := []string{"private.example.com", "mixed.example.com", "mapped.example.com", "nat.example.com", "unique.example.com"}
	var names []string
	for name, addresses := range points {
		i.Point(name, addresses...)
		names = append(names, name)
	}
	for _, address := range []string{"10.0.0.5:443", "192.168.0.5:443", "[fd12:3456::5]:443", "[64:ff9b::a00:5]:443", filesAt + ":443", "127.0.0.1:443", "[::1]:443", "0.0.0.0:443", "169.254.169.254:443", "[fe80::1]:443", "[fd00:ec2::254]:443", "168.63.129.16:443", "100.100.100.200:443"} {
		i.site(address, echo)
	}
	listed := start(i, hosts(strings.Join(names, ",")))
	internal := start(i, map[string]string{"EGRESS_INTERNAL_HOSTS": strings.Join(names, ",")})
	for _, name := range names {
		target := name + ":443"
		_, status, body := listed.connectTo(target)
		if status != "403 Forbidden (egress denied "+target+")" {
			t.Errorf("%s: %s %s", name, status, body)
		}
		advised := strings.Contains(body, "an operator can add "+target+" to EGRESS_INTERNAL_HOSTS if the host is your own")
		if advised != slices.Contains(own, name) {
			t.Errorf("%s: %s", name, body)
		}
		_, status, body = internal.connectTo(target)
		if want := slices.Contains(own, name); (status == "200 Connection Established") != want || !want && !strings.HasPrefix(status, "403 ") {
			t.Errorf("%s as an internal host: %s %s", name, status, body)
		}
	}
	for _, address := range i.reached() {
		if !slices.Contains([]string{"10.0.0.5:443", "192.168.0.5:443", "[fd12:3456::5]:443", "[64:ff9b::a00:5]:443", filesAt + ":443"}, address) {
			t.Errorf("%s was dialed", address)
		}
	}
}

func TestAHostThatChangesItsAddress(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "EGR-5")
	i := newInternet(t)
	i.Point("rebind.example.com", filesAt)
	i.Point("rebind.example.com", "10.0.0.5")
	i.site(filesAt+":443", echo)
	i.site("10.0.0.5:443", echo)
	b := start(i, hosts("rebind.example.com"))
	if _, status, _ := b.connectTo("rebind.example.com:443"); status != "200 Connection Established" {
		t.Error(status)
	}
	if got := b.reached(); !slices.Equal(got, []string{filesAt + ":443"}) || len(b.Asked()) != 1 {
		t.Errorf("dialed %v after looking up %v", got, b.Asked())
	}
	if _, status, _ := b.connectTo("rebind.example.com:443"); !strings.HasPrefix(status, "403 ") {
		t.Error(status)
	}
}

func TestHostsThatCannotBeReached(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "EGR-16")
	i := newInternet(t)
	i.Point("down.example.com", filesAt)
	b := start(i, hosts("down.example.com, nowhere.example.com, down.example.com:80"))
	for target, why := range map[string]string{"down.example.com:443": "the host is unreachable", "nowhere.example.com:443": "the host does not resolve"} {
		_, status, body := b.connectTo(target)
		if status != "502 Bad Gateway (egress failed "+target+")" || body != "egress failed: "+target+": "+why+"\n" {
			t.Errorf("%s %q", status, body)
		}
	}
	if status, body, err := b.get("http://down.example.com/"); err != nil || status != 502 || body != "egress failed: down.example.com:80: the host is unreachable\n" {
		t.Errorf("%d %q %v", status, body, err)
	}
	if lines := b.log.lines("egress failed"); len(lines) != 3 {
		t.Errorf("logged %v", lines)
	}
}

func TestOneSideMayFinishFirst(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "EGR-2")
	i := newInternet(t)
	i.Point("files.example.com", filesAt)
	l := i.listen(filesAt + ":8443")
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			go func() {
				all, _ := io.ReadAll(c)
				fmt.Fprintf(c, "%d bytes until the end, ", len(all))
				time.Sleep(50 * time.Millisecond)
				io.WriteString(c, "then this")
				c.Close()
			}()
		}
	}()
	b := start(i, hosts("files.example.com:8443"))
	upload := strings.Repeat("x", 300_000)
	s := b.dial().send("CONNECT files.example.com:8443 HTTP/1.1\r\n\r\nearly")
	if status, _ := s.answer(); status != "200 Connection Established" {
		t.Fatal(status)
	}
	s.send(upload).CloseWrite()
	rest, err := io.ReadAll(s.in)
	if want := "300005 bytes until the end, then this"; err != nil || string(rest) != want {
		t.Errorf("%q %v", rest, err)
	}
	b.await("the line of the tunnel", func() bool { return len(b.log.lines("tunnel")) == 1 })
	if l := b.log.lines("tunnel")[0]; l["end"] != "done" || l["host"] != "files.example.com" || l["sent"].(float64) < 300_005 {
		t.Errorf("logged %v", l)
	}
	left := b.dial().send("CONNECT files.example.com:8443 HTTP/1.1\r\n\r\n")
	left.answer()
	left.SetLinger(0)
	left.Close()
	b.await("the end of a tunnel whose sandbox is gone", func() bool { return len(b.log.lines("tunnel")) == 2 })
}

func TestPlainRequestsAreCheckedAndWrittenAnew(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "EGR-2", "EGR-7")
	i := newInternet(t)
	i.Point("files.example.com", filesAt)
	i.Point("other.example.com", strangerAt)
	i.Point("inside.example.com", "10.0.0.5")
	seen := make(chan string, 100)
	record := func(name string) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			body, _ := io.ReadAll(r.Body)
			seen <- fmt.Sprintf("%s: %s %s host=%s body=%q upgrade=%q auth=%q forwarded=%q", name, r.Method, r.RequestURI, r.Host, body, r.Header.Get("Upgrade")+r.Header.Get("X-Hop"), r.Header.Get("Proxy-Authorization"), r.Header.Get("X-Forwarded-For"))
			fmt.Fprint(w, name)
		}
	}
	i.site(filesAt+":80", record("files"))
	i.site(strangerAt+":80", record("other"))
	i.site("10.0.0.5:80", record("inside"))
	b := start(i, hosts("files.example.com:80 inside.example.com:80"))
	expect := func(want ...string) {
		t.Helper()
		var got []string
		for len(seen) > 0 {
			got = append(got, <-seen)
		}
		if !slices.Equal(got, want) {
			t.Errorf("the hosts saw\n%s\nnot\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
		}
	}

	s := b.dial().send("GET http://files.example.com/a HTTP/1.1\r\nHost: other.example.com\r\nProxy-Authorization: Basic eA==\r\nConnection: X-Hop\r\nX-Hop: secret\r\n\r\n")
	if status, body := s.answer(); status != "200 OK" || body != "files" {
		t.Errorf("%s %q", status, body)
	}
	expect(`files: GET /a host=files.example.com body="" upgrade="" auth="" forwarded=""`)
	for _, path := range []string{"/?p=a.git;a=snapshot;h=1", "/a?x=%zz&b=1", "/a//b/../c%2Fd?z=1&a=2"} {
		b.dial().send("GET http://files.example.com" + path + " HTTP/1.1\r\nHost: files.example.com\r\n\r\n").answer()
		expect("files: GET " + path + ` host=files.example.com body="" upgrade="" auth="" forwarded=""`)
	}
	s.send("GET http://other.example.com/b HTTP/1.1\r\nHost: files.example.com\r\n\r\n")
	if status, _ := s.answer(); status != "403 Forbidden (egress denied other.example.com:80)" {
		t.Error(status)
	}
	expect()

	s = b.dial().send("GET http://files.example.com/c HTTP/1.1\r\nHost: files.example.com\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
	s.answer()
	expect(`files: GET /c host=files.example.com body="" upgrade="" auth="" forwarded=""`)

	const hidden = "GET http://inside.example.com/hidden HTTP/1.1\r\nHost: inside.example.com\r\n\r\n"
	s = b.dial().send("POST http://files.example.com/d HTTP/1.1\r\nHost: files.example.com\r\nContent-Length: " + fmt.Sprint(5+len(hidden)) + "\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n" + hidden)
	s.answer()
	if status, _ := s.answer(); status != "403 Forbidden (egress denied inside.example.com:80)" && status != "EOF" {
		t.Errorf("the hidden request got %q", status)
	}
	expect(`files: POST /d host=files.example.com body="" upgrade="" auth="" forwarded=""`)
	s = b.dial().send("POST http://files.example.com/e HTTP/1.1\r\nHost: files.example.com\r\nContent-Length: " + fmt.Sprint(len(hidden)) + "\r\n\r\n" + hidden)
	s.answer()
	expect(fmt.Sprintf(`files: POST /e host=files.example.com body=%q upgrade="" auth="" forwarded=""`, hidden))
	for _, framing := range []string{
		"Content-Length: 5\r\nContent-Length: 6", "Transfer-Encoding : chunked", "Transfer-Encoding: x\r\nTransfer-Encoding: chunked", "Transfer-Encoding: chunked, identity",
		"Content-Length: +5", "Content-Length: 5\r\n Transfer-Encoding: chunked\r\nX\x00: a", "Transfer-Encoding: \x0bchunked",
	} {
		s := b.dial().send("POST http://files.example.com/f HTTP/1.1\r\nHost: files.example.com\r\n" + framing + "\r\n\r\n0\r\n\r\n" + hidden)
		if status, _ := s.answer(); !strings.HasPrefix(status, "400 ") && !strings.HasPrefix(status, "501 ") {
			t.Errorf("%q: %s", framing, status)
		}
	}
	expect()
}

func TestLimitsOfASandbox(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "EGR-20")
	if Standard.PerSandbox != 256 || Standard.Total != 1024 {
		t.Errorf("the limits are %+v", Standard)
	}
	b := start(files(t), hosts("files.example.com, files.example.com:80"), func(l *Limits) { l.PerSandbox, l.Total = 3, 5 })
	from := func(address string) *socket {
		c, err := (&net.Dialer{LocalAddr: &net.TCPAddr{IP: net.ParseIP(address)}}).Dial("tcp", b.address)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { c.Close() })
		c.SetDeadline(time.Now().Add(patience.For(10 * time.Second)))
		return &socket{c.(*net.TCPConn), bufio.NewReader(c), t}
	}
	const ask = "CONNECT files.example.com:443 HTTP/1.1\r\n\r\n"
	open := func(address string) (*socket, string, string) {
		s := from(address).send(ask)
		status, body := s.answer()
		return s, status, body
	}
	var held []*socket
	for range 3 {
		s, status, _ := open("127.0.0.2")
		if status != "200 Connection Established" {
			t.Fatal(status)
		}
		held = append(held, s)
	}
	if _, status, body := open("127.0.0.2"); status != "503 Service Unavailable (egress failed files.example.com:443)" || body != "egress failed: files.example.com:443: too many open connections from this sandbox\n" {
		t.Errorf("%s %q", status, body)
	}
	waiting := []*socket{from("127.0.0.2"), from("127.0.0.2"), from("127.0.0.2")}
	b.await("the end of a connection far over the limit", func() bool {
		last := from("127.0.0.2")
		defer last.Close()
		last.SetDeadline(time.Now().Add(200 * time.Millisecond))
		_, err := last.in.ReadByte()
		return !errors.Is(err, os.ErrDeadlineExceeded)
	})
	for _, s := range waiting {
		s.Close()
	}
	for range 2 {
		if _, status, _ := open("127.0.0.3"); status != "200 Connection Established" {
			t.Errorf("another sandbox gets %s", status)
		}
	}
	if _, status, body := open("127.0.0.4"); !strings.HasPrefix(status, "503 ") || !strings.HasSuffix(body, "too many open connections in total\n") {
		t.Errorf("%s %q", status, body)
	}
	var many []*socket
	for n := range 30 {
		many = append(many, from(fmt.Sprintf("127.0.1.%d", n/3+1)))
	}
	begin := time.Now()
	b.await("the end of the connections far over the total", func() bool {
		open := 0
		for _, s := range many {
			s.SetReadDeadline(time.Now().Add(5 * time.Millisecond))
			if _, err := s.in.Peek(1); errors.Is(err, os.ErrDeadlineExceeded) {
				open++
			}
		}
		return open <= 5
	})
	if took := time.Since(begin); took > 5*time.Second {
		t.Errorf("they were held for %s", took)
	}
	for _, s := range many {
		s.Close()
	}
	held[0].Close()
	b.await("a free place", func() bool {
		s, status, _ := open("127.0.0.2")
		s.Close()
		return status == "200 Connection Established"
	})
}

func TestConnectionsThatNeverEnd(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "EGR-21")
	if Standard.Idle != 10*time.Minute || Standard.Life != 6*time.Hour || Standard.Bytes != 16<<30 {
		t.Errorf("the limits are %+v", Standard)
	}
	i := newInternet(t)
	i.Point("files.example.com", filesAt)
	l := i.listen(filesAt + ":8443")
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			go io.Copy(c, c)
		}
	}()
	talk := func(s *socket, pause time.Duration, size int) time.Duration {
		begin := time.Now()
		buffer := make([]byte, size)
		for {
			if _, err := s.Write(buffer); err != nil {
				break
			}
			if _, err := io.ReadFull(s.in, buffer); err != nil {
				break
			}
			time.Sleep(pause)
		}
		return time.Since(begin)
	}
	for _, c := range []struct {
		end    string
		change func(*Limits)
		pause  time.Duration
		size   int
	}{
		{"idle", func(l *Limits) { l.Idle = 400 * time.Millisecond }, time.Hour, 1},
		{"open for too long", func(l *Limits) { l.Idle, l.Life = 400*time.Millisecond, time.Second }, 50 * time.Millisecond, 1},
		{"too many bytes", func(l *Limits) { l.Bytes = 1 << 20 }, 0, 10_000},
	} {
		b := start(i, hosts("files.example.com:8443"), c.change)
		s, status, _ := b.connectTo("files.example.com:8443")
		if status != "200 Connection Established" {
			t.Fatal(status)
		}
		if c.pause == time.Hour {
			io.Copy(io.Discard, s.in)
		} else if took := talk(s, c.pause, c.size); c.end == "open for too long" && took < 900*time.Millisecond {
			t.Errorf("a busy connection ended after %s", took)
		}
		b.await("the line of the tunnel", func() bool { return len(b.log.lines("tunnel")) == 1 })
		if got := b.log.lines("tunnel")[0]["end"]; got != c.end {
			t.Errorf("the log says %q, not %q", got, c.end)
		}
	}
}

func TestSlowSandboxesAndSlowHosts(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "EGR-22")
	if Standard.Header != 10*time.Second || Standard.Reach != 10*time.Second {
		t.Errorf("the limits are %+v", Standard)
	}
	i := files(t)
	b := start(i, hosts("files.example.com"), func(l *Limits) { l.Header, l.Reach = 300*time.Millisecond, time.Second })
	slow := b.dial()
	begin := time.Now()
	go func() {
		for _, c := range "CONNECT files.example.com:443 HTTP/1.1\r\nX-Slow: " + strings.Repeat("x", 1000) {
			if _, err := slow.Write([]byte(string(c))); err != nil {
				return
			}
			time.Sleep(20 * time.Millisecond)
		}
	}()
	io.Copy(io.Discard, slow.in)
	if took := time.Since(begin); took > 3*time.Second {
		t.Errorf("a slow sandbox was heard out for %s", took)
	}
	i.Silence()
	begin = time.Now()
	s := b.dial().send("CONNECT files.example.com:443 HTTP/1.1\r\n\r\n")
	status, body := s.answer()
	if took := time.Since(begin); took < time.Second || took > 3*time.Second || status != "504 Gateway Timeout (egress failed files.example.com:443)" || !strings.HasSuffix(body, "the host does not answer in time\n") {
		t.Errorf("after %s: %s %q", took, status, body)
	}
}

func TestLife(t *testing.T) {
	t.Parallel()
	b := start(files(t), hosts("files.example.com"))
	s := b.dial().send("GET /livez HTTP/1.1\r\nHost: x\r\n\r\n")
	if status, _ := s.answer(); status != "200 OK" {
		t.Error(status)
	}
	s.send("GET /other HTTP/1.1\r\nHost: x\r\n\r\n")
	if status, body := s.answer(); status != "400 Bad Request (egress denied)" || !strings.Contains(body, "this is a proxy") {
		t.Errorf("%s %q", status, body)
	}
}

func TestTheConnectionToTheHostEndsToo(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "EGR-23")
	flood := func(s *socket) {
		for chunk := make([]byte, 1<<20); ; {
			if _, err := s.Write(chunk); err != nil {
				return
			}
		}
	}
	for name, attack := range map[string]func(b *bench) *socket{
		"a silent host, and a sandbox that has finished": func(b *bench) *socket {
			s, _, _ := b.connectTo("files.example.com:8443")
			s.CloseWrite()
			return s
		},
		"a host that does not read": func(b *bench) *socket {
			s, _, _ := b.connectTo("files.example.com:8443")
			go flood(s)
			return s
		},
		"plain HTTP to a host that does not read": func(b *bench) *socket {
			s := b.dial().send("POST http://files.example.com:8443/ HTTP/1.1\r\nHost: files.example.com\r\nContent-Length: 1000000000\r\n\r\n")
			go flood(s)
			return s
		},
	} {
		i := newInternet(t)
		i.Point("files.example.com", filesAt)
		accepted := make(chan net.Conn, 1)
		l := i.listen(filesAt + ":8443")
		go func() {
			if c, err := l.Accept(); err == nil {
				accepted <- c
			}
		}()
		var mine net.Conn
		i.closed = make(chan struct{})
		b := start(i, hosts("files.example.com:8443"), func(l *Limits) { l.Idle = 500 * time.Millisecond })
		attack(b)
		mine = <-accepted
		select {
		case <-i.closed:
		case <-time.After(patience.For(5 * time.Second)):
			t.Errorf("%s: the connection to the host is still open", name)
		}
		mine.Close()
	}
}

func TestATunnelIsForItsHostOnly(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "EGR-1", "EGR-24")
	i := newInternet(t)
	i.Point("files.example.com", filesAt)
	heard := make(chan string, 100)
	i.site(filesAt+":443", func(w http.ResponseWriter, r *http.Request) {
		heard <- r.Host
		fmt.Fprint(w, "hello")
	})
	b := start(i, hosts("files.example.com"))
	for name, c := range map[string]struct {
		server string
		slow   bool
		reason string
	}{
		"the host":             {server: "files.example.com"},
		"the host, in pieces":  {server: "files.example.com", slow: true},
		"another site":         {server: "other.example.net", reason: "the tunnel is used for another host, other.example.net"},
		"a part of the domain": {server: "example.com", reason: "the tunnel is used for another host, example.com"},
		"no name":              {reason: "the tunnel does not begin with TLS for this host"},
	} {
		before := len(b.log.lines("egress denied"))
		s, _, _ := b.connectTo("files.example.com:443")
		var wire net.Conn = s.TCPConn
		if c.slow {
			wire = pieces{wire}
		}
		secure := tls.Client(wire, &tls.Config{ServerName: c.server, InsecureSkipVerify: true})
		_, err := fmt.Fprint(secure, "GET / HTTP/1.1\r\nHost: other.example.net\r\nConnection: close\r\n\r\n")
		if c.reason == "" {
			answer, _ := io.ReadAll(secure)
			if err != nil || !strings.HasSuffix(string(answer), "hello") || len(heard) != 1 {
				t.Errorf("%s: %q %v", name, answer, err)
			} else {
				<-heard
			}
			continue
		}
		if err == nil || !strings.Contains(err.Error(), "unrecognized name") || len(heard) != 0 {
			t.Errorf("%s: %v", name, err)
		}
		advice := ""
		if c.server != "" {
			advice = "add " + c.server + ":443 to EGRESS_HOSTS"
		}
		lines := b.log.lines("egress denied")
		if len(lines) != before+1 || lines[before]["host"] != "files.example.com" || lines[before]["reason"] != c.reason || lines[before]["advice"] != advice || lines[before]["sandbox"] != "127.0.0.1" {
			t.Errorf("%s: logged %v", name, lines[before:])
		}
	}
	s, _, _ := b.connectTo("files.example.com:443")
	s.send("GET / HTTP/1.1\r\nHost: other.example.net\r\n\r\n")
	if rest, _ := io.ReadAll(s.in); strings.Contains(string(rest), "HTTP/") {
		t.Errorf("without TLS the host says %q", rest)
	}
	tunnels, refusals := len(b.log.lines("tunnel")), len(b.log.lines("egress denied"))
	unused, _, _ := b.connectTo("files.example.com:443")
	unused.Close()
	b.await("the line of a tunnel nobody used", func() bool { return len(b.log.lines("tunnel")) > tunnels })
	if now := len(b.log.lines("egress denied")); now != refusals {
		t.Errorf("%d refusals after a tunnel nobody used, not %d", now, refusals)
	}
}

type pieces struct{ net.Conn }

func (p pieces) Write(b []byte) (int, error) {
	for n := range b {
		if _, err := p.Conn.Write(b[n : n+1]); err != nil {
			return n, err
		}
	}
	return len(b), nil
}

func TestWhatNobodyTakesIsNotKept(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("the size of the buffers is known on Linux only")
	}
	t.Parallel()
	spec.Covers(t, "EGR-25")
	g := newRegistry(t)
	g.Point("files.example.com", filesAt)
	l := g.listen(filesAt + ":8443")
	both := make(chan net.Conn)
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			both <- c
		}
	}()
	var stored atomic.Int64
	g.site(storageAt+":443", func(w http.ResponseWriter, r *http.Request) {
		for chunk := make([]byte, 16<<10); ; {
			n, err := w.Write(chunk)
			if stored.Add(int64(n)); err != nil {
				return
			}
		}
	})
	env := with(g.env(), "EGRESS_HOSTS", "files.example.com:8443")
	b := start(g.internet, env)
	fill := func(to net.Conn) (kept int) {
		for chunk := make([]byte, 16<<10); ; {
			to.SetWriteDeadline(time.Now().Add(300 * time.Millisecond))
			n, err := to.Write(chunk)
			if kept += n; err != nil {
				return kept
			}
		}
	}
	drain := func(from io.Reader, size int64) {
		if _, err := io.CopyN(io.Discard, from, size); err != nil {
			t.Error(err)
		}
	}
	const most, warm = 1<<20 + 500<<10, 40 << 20
	for range 32 {
		b.dial().send("CONNECT files.example.com:8443 HTTP/1.1\r\n\r\n").answer()
		defer (<-both).Close()
	}
	for name, turn := range map[string]func(sandbox, host net.Conn) (from, to net.Conn){
		"to the host":    func(sandbox, host net.Conn) (from, to net.Conn) { return sandbox, host },
		"to the sandbox": func(sandbox, host net.Conn) (from, to net.Conn) { return host, sandbox },
	} {
		s := b.dial()
		s.SetReadBuffer(128 << 10)
		s.SetWriteBuffer(128 << 10)
		s.send("CONNECT files.example.com:8443 HTTP/1.1\r\n\r\n").answer()
		host := <-both
		defer host.Close()
		from, to := turn(s.TCPConn, host)
		go func() {
			from.Write(make([]byte, warm))
		}()
		drain(to, warm)
		if kept := fill(from); kept > most {
			t.Errorf("%s: %d KiB are on the way", name, kept>>10)
		}
	}
	s, _, _ := b.connectTo(images + ":443")
	s.SetReadBuffer(128 << 10)
	secure := tls.Client(s.TCPConn, &tls.Config{ServerName: images, InsecureSkipVerify: true})
	fmt.Fprintf(secure, "GET /v2/base/blobs/%s HTTP/1.1\r\nHost: %s\r\n\r\n", g.digest(), images)
	drain(secure, warm)
	time.Sleep(time.Second)
	if kept := stored.Load() - warm; kept > most {
		t.Errorf("a download: %d KiB are on the way", kept>>10)
	}
}
