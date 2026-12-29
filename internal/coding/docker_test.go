//go:build linux && docker

package coding_test

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"image/png"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/e2e/boxes"
	"lumi/e2e/rig"
	"lumi/e2e/world"
	"lumi/internal/coding"
	"lumi/internal/coding/box/docker"
	"lumi/internal/db/dbtest"
	"lumi/internal/spec"
)

const checkLabel = "lumi.check"

type engine struct {
	t    *testing.T
	http *http.Client
}

func (e engine) ask(method, path, kind string, body io.Reader) (int, []byte) {
	e.t.Helper()
	req, err := http.NewRequest(method, "http://docker/v1.44"+path, body)
	if err != nil {
		e.t.Fatal(err)
	}
	req.Header.Set("Content-Type", kind)
	res, err := e.http.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(res.Body)
	if err != nil {
		e.t.Fatal(err)
	}
	return res.StatusCode, raw
}

func (e engine) do(method, path string, in object) []byte {
	e.t.Helper()
	raw, err := json.Marshal(in)
	if err != nil {
		e.t.Fatal(err)
	}
	status, out := e.ask(method, path, "application/json", bytes.NewReader(raw))
	if status >= 400 {
		e.t.Fatalf("%s %s: %d %s", method, path, status, out)
	}
	return out
}

func (e engine) image(name string, env ...string) {
	e.t.Helper()
	recipe, err := os.ReadFile("../../deploy/Dockerfile")
	if err != nil {
		e.t.Fatal(err)
	}
	_, last, found := strings.Cut(string(recipe), "FROM tools AS sandbox\n")
	if !found {
		e.t.Fatal("the Dockerfile has no target sandbox")
	}
	last, _, _ = strings.Cut(last, "\nFROM ")
	last = "FROM " + os.Getenv("LUMI_TEST_SANDBOX_IMAGE") + "\nLABEL " + checkLabel + "=1\n" + strings.Replace(last, "--from=build ", "", 1)
	for _, pair := range env {
		last += "\nENV " + pair + "\n"
	}
	binary, err := os.ReadFile(boxes.Program(e.t))
	if err != nil {
		e.t.Fatal(err)
	}
	var files bytes.Buffer
	w := tar.NewWriter(&files)
	for _, f := range []tar.Header{{Name: "Dockerfile", Mode: 0o644, Size: int64(len(last))}, {Name: "lumi", Mode: 0o755, Size: int64(len(binary))}} {
		if err := w.WriteHeader(&f); err != nil {
			e.t.Fatal(err)
		}
		if f.Name == "lumi" {
			_, err = w.Write(binary)
		} else {
			_, err = w.Write([]byte(last))
		}
		if err != nil {
			e.t.Fatal(err)
		}
	}
	if err := w.Close(); err != nil {
		e.t.Fatal(err)
	}
	status, out := e.ask("POST", "/build?nocache=1&t="+name, "application/x-tar", &files)
	if status != http.StatusOK || bytes.Contains(out, []byte(`"error"`)) {
		e.t.Fatalf("build the image: %d %s", status, out)
	}
	e.t.Cleanup(func() { e.ask("DELETE", "/images/"+name+"?force=true", "", nil) })
}

func (e engine) join(network string, aliases ...string) {
	e.t.Helper()
	e.do("POST", "/networks/create", object{"Name": network, "Internal": true, "Labels": object{checkLabel: "1"}})
	self, err := os.Hostname()
	if err != nil {
		e.t.Fatal(err)
	}
	e.do("POST", "/networks/"+network+"/connect", object{"Container": self, "EndpointConfig": object{"Aliases": aliases}})
	e.t.Cleanup(func() {
		e.ask("POST", "/networks/"+network+"/disconnect", "application/json", strings.NewReader(`{"Container":"`+self+`","Force":true}`))
		e.ask("DELETE", "/networks/"+network, "", nil)
	})
}

func onDocker(t *testing.T, env ...string) (*bench, engine, *docker.Runtime) {
	t.Helper()
	e := engine{t, &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", "/var/run/docker.sock")
	}}}}
	name := "lumi-check-" + strings.ToLower(rand.Text()[:10])
	e.image(name, env...)
	e.join(name)
	r, err := docker.New("", name, name, name, "")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		all, _ := r.List(context.Background())
		for _, one := range all {
			r.Delete(context.Background(), one)
		}
		var caches struct{ Volumes []struct{ Name string } }
		b := e.do("GET", "/volumes?filters="+url.QueryEscape(`{"label":["lumi.sandbox=`+name+`"]}`), nil)
		if err := json.Unmarshal(b, &caches); err != nil || len(caches.Volumes) == 0 {
			t.Errorf("the caches carry no label: %v, %s", err, b)
		}
		for _, one := range caches.Volumes {
			r.DropCache(context.Background(), one.Name)
		}
	})
	return benchOn(t, r), e, r
}

func TestASandboxIsAContainerOfItsOwn(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-31")
	b, e, r := onDocker(t)
	b.project("group/app", map[string]string{"a.txt": "one\n"})
	b.use("clone_repository", object{"project": "group/app"})
	first := b.name()
	got := b.sh("id -u; grep CapEff /proc/self/status; cat /sys/fs/cgroup/memory.max /sys/fs/cgroup/pids.max; curl -sS -m 3 http://1.1.1.1 2>&1; echo two > a.txt; echo kept > $XDG_CACHE_HOME/x")
	b.contains(got, "1000\nCapEff:\t0000000000000000\n8589934592\n4096\ncurl: ")
	var made struct {
		HostConfig struct {
			Privileged  bool
			NetworkMode string
			Binds       []string
		}
		Mounts []struct{ Type, Name string }
	}
	b.Must(json.Unmarshal(e.do("GET", "/containers/"+first+"/json", nil), &made))
	if made.HostConfig.Privileged || made.HostConfig.NetworkMode != r.Network || len(made.HostConfig.Binds) > 0 || len(made.Mounts) != 2 {
		t.Errorf("the container is %+v", made)
	}
	for _, m := range made.Mounts {
		if m.Type != "volume" {
			t.Errorf("the sandbox holds %+v of the host", m)
		}
	}
	b.end()
	e.do("POST", "/containers/"+first+"/kill", nil)
	if found, err := r.Look(t.Context(), first); err != nil || !strings.Contains(found.Reason, "exit code 137") {
		t.Errorf("a killed container is %+v, %v", found, err)
	}
	b.again()
	b.contains(b.sh("cat a.txt $XDG_CACHE_HOME/x"), "two\nkept\n")
	second := b.name()
	if names, err := r.List(t.Context()); err != nil || len(names) != 1 || names[0] != second || second == first {
		t.Errorf("the sandboxes are %q, %v, want only %s", names, err, second)
	}
	for _, m := range made.Mounts {
		if status, _ := e.ask("GET", "/volumes/"+m.Name, "", nil); (status == http.StatusOK) != strings.HasPrefix(m.Name, "lumi-") {
			t.Errorf("after the sandbox is gone, volume %s answers %d", m.Name, status)
		}
	}
	other, err := docker.New("", "another", "127.0.0.1:1/none:1", r.Network, "")
	b.Must(err)
	if names, err := other.List(t.Context()); err != nil || len(names) != 0 {
		t.Errorf("another installation sees %q, %v", names, err)
	}
	if err := other.Create(t.Context(), spare("lumi-never")); err == nil || !strings.Contains(err.Error(), "127.0.0.1:1") {
		t.Errorf("an image that cannot be pulled gives %v", err)
	}
}

const service = `package main

import ("fmt"; "io"; "net/http"; "os")

func ask(url string) string {
	res, err := http.Get(url)
	if err != nil { return err.Error() }
	defer res.Body.Close()
	raw, _ := io.ReadAll(res.Body)
	return string(raw)
}

func main() {
	if os.Args[1] == "ask" { fmt.Println(ask(os.Args[2])); return }
	panic(http.ListenAndServe(":"+os.Args[1], http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if len(os.Args) > 2 { fmt.Fprintf(w, "%s heard %s", os.Args[1], ask(os.Args[2])) } else { fmt.Fprintf(w, "hello from %s", os.Args[1]) }
	})))
}
`

func compiled(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "main.go"), []byte(service), 0o600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("go", "build", "-ldflags=-s -w", "-o", "server", "main.go")
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "CGO_ENABLED=0", "GOFLAGS=")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	raw, err := os.ReadFile(filepath.Join(dir, "server"))
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func TestASandboxIsShutIn(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-40", "SBX-42")
	b, e, r := onDocker(t)
	b.project("group/app", map[string]string{"a.txt": "one\n"})
	b.use("clone_repository", object{"project": "group/app"})
	own, err := os.Hostname()
	if err != nil {
		t.Fatal(err)
	}
	const elsewhere = "registry.example.com"
	e.join(r.Network+"-outside", elsewhere)
	addresses, err := net.LookupHost(elsewhere)
	if err != nil {
		t.Fatal(err)
	}
	listener, err := net.Listen("tcp", addresses[0]+":0")
	if err != nil {
		t.Fatal(err)
	}
	site := &httptest.Server{Listener: listener, Config: &http.Server{Handler: http.NotFoundHandler()}}
	site.Start()
	defer site.Close()
	inside := fmt.Sprintf("%s:%d", elsewhere, listener.Addr().(*net.TCPAddr).Port)
	proxy := world.Egress(t, map[string]string{"EGRESS_INTERNAL_HOSTS": inside, "LISTEN": ":0"})
	proxy.Until("the proxy", func() bool { return proxy.Address() != "" })
	_, port, _ := net.SplitHostPort(proxy.Address())
	r.Proxy = "http://" + own + ":" + port
	database, err := pgx.ParseConfig(dbtest.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	var lines []string
	config := coding.Config{Runtime: r, HTTP: http.DefaultClient, Key: func(string) string { return "the key" }, Now: time.Now, Sleep: soon}
	err = config.Isolated(t.Context(), coding.Isolation{Allowed: inside, Closed: []string{fmt.Sprintf("%s:%d", database.Host, database.Port)}}, func(line string) { lines = append(lines, line) })
	if err != nil || len(lines) != 7 {
		t.Errorf("%v after\n%s", err, strings.Join(lines, "\n"))
	}
	if left, err := r.List(t.Context()); err != nil || len(left) > 0 {
		t.Errorf("the check leaves %v, %v", left, err)
	}
}

func TestTheStackOfARepositoryRunsInTheSandbox(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-11")
	b, _, _ := onDocker(t)
	b.project("group/app", map[string]string{
		"server":     compiled(t),
		"Dockerfile": "FROM scratch\nCOPY --chmod=755 server /server\nRUN [\"/server\", \"ask\", \"http://localhost:1/\"]\nENTRYPOINT [\"/server\"]\n",
		"compose.yaml": `services:
  web: {build: ., command: ["8080", "http://main-db:9000/"], ports: ["80:8080"], depends_on: [db]}
  db: {build: ., container_name: main-db, command: ["9000"], expose: ["9000"]}
  twin: {build: ., command: ["9000"], expose: ["9000"], profiles: [twin]}
`,
		"ask.sh": "docker compose run --rm web ask http://db:9000/\ndocker-compose ps --services | sort\n",
	})
	b.use("clone_repository", object{"project": "group/app"})
	b.contains(b.sh("docker compose up -d --build"), "The command succeeded", "- db, running: port 9000\n", "- web, running: port 8080 (published as 80)\n")
	b.use("wait_for_port", object{"port": 8080, "timeoutSeconds": 10})
	b.contains(b.sh("curl -fsS http://127.0.0.1:8080/"), "8080 heard hello from 9000")
	b.contains(b.sh("bash ask.sh"), "hello from 9000", "db\nweb\n")
	b.contains(b.sh("docker build -q -t own . && docker run --rm own ask http://localhost:8080/"), "8080 heard hello from 9000")
	b.use("start_process", object{"command": "docker compose --profile twin up -d --build"})
	rig.Eventually(t, "the conflict", func() bool {
		return strings.Contains(b.use("process_logs", object{"id": "p1"}), "PORT CONFLICT: db, twin all listen on 9000.")
	})
	b.contains(b.sh("docker compose --profile twin down; echo $(docker ps -aq | wc -l) left"), "\n0 left\n")
}

func TestAServiceReachesTheHostsOfTheOperatorDirectly(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-45")
	direct, err := os.Hostname()
	if err != nil {
		t.Fatal(err)
	}
	b, _, _ := onDocker(t, "HTTP_PROXY=http://127.0.0.1:1", "NO_PROXY=localhost,127.0.0.1,"+direct)
	listener, err := net.Listen("tcp", ":0")
	b.Must(err)
	site := &httptest.Server{Listener: listener, Config: &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { io.WriteString(w, "reached directly") })}}
	site.Start()
	defer site.Close()
	address := fmt.Sprintf("http://%s:%d/", direct, listener.Addr().(*net.TCPAddr).Port)
	b.project("group/app", map[string]string{
		"server":       compiled(t),
		"Dockerfile":   "FROM scratch\nCOPY --chmod=755 server /server\nRUN [\"/server\", \"ask\", \"" + address + "\"]\nENTRYPOINT [\"/server\"]\n",
		"compose.yaml": "services:\n  web: {build: {context: ., args: {NO_PROXY: own.example.com}}, environment: {NO_PROXY: own.example.com}}\n",
	})
	b.use("clone_repository", object{"project": "group/app"})
	for _, command := range []string{
		"docker compose --progress plain build --no-cache web",
		"docker compose run --rm web ask " + address,
		"docker build --progress=plain --no-cache -t own .",
		"docker run --rm own ask " + address,
	} {
		b.contains(b.sh(command+" 2>&1"), "reached directly")
	}
}

func TestTheModelSeesAPage(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-12", "SBX-37")
	b, _, _ := onDocker(t)
	b.project("group/site", map[string]string{"index.html": `<body style="margin:0;background:#00ff00"><button onclick="document.title = 'bought'">Buy</button><script>
console.error("the cart is", "empty"); fetch("/missing");
setInterval(() => document.body.style.background = document.body.style.background == "red" ? "blue" : "red", 200);
setTimeout(() => { throw new Error("late") }, 0)</script>`, "steps.js": `(async () => {
const browser = await require("/app/node_modules/playwright-core").chromium.launch()
const context = await browser.newContext({ recordVideo: { dir: ".acceptance" } }), page = await context.newPage()
await page.goto("http://localhost:3000/")
await page.click("button")
const title = await page.title()
await context.close()
console.log(title, await page.video().path())
await browser.close()
})()`})
	b.use("clone_repository", object{"project": "group/site"})
	b.use("start_process", object{"command": "python3 -m http.server 3000"})
	b.use("wait_for_port", object{"port": 3000})
	shot := b.result("screenshot", object{"url": "http://localhost:3000/", "width": 640, "height": 480})
	b.contains(shot.Text, "- the cart is empty", "- Error: late", "404")
	if len(shot.Images) != 1 {
		t.Fatalf("the screenshot gives %d pictures: %s", len(shot.Images), shot.Text)
	}
	picture, err := png.Decode(bytes.NewReader(shot.Images[0].Data))
	b.Must(err)
	if size := picture.Bounds().Size(); size.X != 640 || size.Y != 480 {
		t.Errorf("the picture has %v", size)
	}
	if r, g, bl, _ := picture.At(320, 240).RGBA(); max(r, g, bl) != 0xffff || min(r, g, bl) != 0 {
		t.Errorf("the page has the colour %x %x %x", r, g, bl)
	}
	steps := b.sh("PLAYWRIGHT_BROWSERS_PATH=/ms-playwright node steps.js; ffmpeg -v error -f lavfi -i testsrc=duration=130:size=65x64:rate=5 .acceptance/long.mp4; echo changed > done.txt")
	_, film, _ := strings.Cut(steps, "bought ")
	film, _, _ = strings.Cut(film, "\n")
	for range 2 {
		b.use("publish", object{"title": "Sell", "description": "One can buy.", "media": []object{{"name": "site/.acceptance/" + filepath.Base(film), "caption": "After"}, {"name": "site/.acceptance/long.mp4", "caption": "Long"}}})
	}
	uploads := b.hub.Uploads()
	if len(uploads) != 2 {
		t.Fatalf("%d uploads after %s", len(uploads), steps)
	}
	for i, want := range []string{"h264,[0-9]+,[0-9]+,[0-9]\\.[0-9]+", "h264,64,64,120\\.0+"} {
		b.contains(b.sh("ffprobe -v error -show_entries stream=codec_name,width,height,duration -of csv=p=0 /workspace/.media/"+uploads[i].Name+" | grep -Ex '"+want+"' && echo as wanted"), "as wanted")
	}
	b.refused("screenshot", object{"url": "http://localhost:3999/"}, "ERR_CONNECTION_REFUSED")
	b.refused("screenshot", object{"url": "file:///etc/passwd"}, "http or https")
}
