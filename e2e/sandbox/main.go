package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"go.yaml.in/yaml/v3"

	"lumi/internal/coding/box"
	"lumi/internal/sandbox"
)

const (
	template = "deploy/kubernetes/sandboxes.yaml"
	patience = 2 * time.Minute
	longest  = 5 * time.Minute
)

var project = map[string]string{
	"go.mod": "module service\n",
	"main.go": `package main

import ("fmt"; "io"; "net/http"; "os")

func main() {
	if os.Args[1] == "ask" {
		res, err := http.Get(os.Args[2])
		if err != nil { panic(err) }
		io.Copy(os.Stdout, res.Body)
		return
	}
	panic(http.ListenAndServe(":"+os.Args[1], http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { fmt.Fprint(w, "hello from ", os.Args[1]) })))
}
`,
	"Dockerfile":   "FROM scratch\nCOPY service /service\nENTRYPOINT [\"/service\"]\n",
	"compose.yaml": "services:\n  web: {build: ., command: ['8080']}\n  data: {build: ., command: ['9000'], volumes: ['kept:/kept']}\nvolumes: {kept: {}}\n",
	"index.html":   "<body style='background:#00ff00'><script>console.error('marker in the console')</script>",
	".gitignore":   "service\n",
}

type trial struct {
	client  *sandbox.Client
	name    string
	image   string
	runtime string
	dir     string
	calls   int
}

func main() {
	if len(os.Args) != 3 {
		fmt.Fprintln(os.Stderr, "go run ./e2e/sandbox <image> <runtime>   start a sandbox of this image with a runtime of Docker, such as runsc, and the rights of "+template+", try it, remove it")
		os.Exit(2)
	}
	if err := try(context.Background(), os.Args[1], os.Args[2]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func try(ctx context.Context, image, runtime string) (err error) {
	t := &trial{image: image, runtime: runtime, name: "lumi-trial-" + strings.ToLower(rand.Text()[:8])}
	if t.dir, err = os.MkdirTemp("", t.name); err != nil {
		return err
	}
	defer os.RemoveAll(t.dir)
	defer func() {
		if err != nil {
			log, _ := exec.Command("docker", "logs", "--tail", "60", t.name).CombinedOutput()
			err = fmt.Errorf("%w\n%s", err, log)
		}
		exec.Command("docker", "rm", "--force", "--volumes", t.name).Run()
	}()
	for _, step := range []struct {
		name string
		do   func(ctx context.Context) error
	}{
		{"the start", t.start},
		{"a checkout", t.checkout},
		{"a command without rights", t.command},
		{"files", t.files},
		{"an image and a container of its own", t.docker},
		{"a stack of Compose", t.compose},
		{"a page in the browser", t.page},
		{"the stop", t.stop},
	} {
		start := time.Now()
		if err := step.do(ctx); err != nil {
			return fmt.Errorf("%s: %w", step.name, err)
		}
		fmt.Printf("ok   %s (%.1fs)\n", step.name, time.Since(start).Seconds())
	}
	return nil
}

func rights() ([]string, error) {
	raw, err := os.ReadFile(template)
	if err != nil {
		return nil, err
	}
	for all := yaml.NewDecoder(bytes.NewReader(raw)); ; {
		var one struct{ Data map[string]string }
		if err := all.Decode(&one); err != nil {
			return nil, fmt.Errorf("%s holds no SANDBOX_POD_TEMPLATE: %w", template, err)
		}
		if one.Data["SANDBOX_POD_TEMPLATE"] == "" {
			continue
		}
		var pod struct {
			Spec struct {
				Containers []struct {
					SecurityContext struct {
						Capabilities struct{ Add []string }
					} `yaml:"securityContext"`
				}
			}
		}
		if err := yaml.Unmarshal([]byte(one.Data["SANDBOX_POD_TEMPLATE"]), &pod); err != nil || len(pod.Spec.Containers) != 1 {
			return nil, errors.Join(errors.New("the template of the pods has no container"), err)
		}
		return pod.Spec.Containers[0].SecurityContext.Capabilities.Add, nil
	}
}

func docker(ctx context.Context, args ...string) (string, error) {
	out, err := exec.CommandContext(ctx, "docker", args...).CombinedOutput()
	if err != nil {
		err = fmt.Errorf("docker %s: %w: %s", args[0], err, out)
	}
	return strings.TrimSpace(string(out)), err
}

func (t *trial) start(ctx context.Context) error {
	add, err := rights()
	if err != nil {
		return err
	}
	key := box.Spec{Name: t.name, Key: rand.Text()}
	args := []string{"run", "--detach", "--name", t.name, "--runtime", t.runtime, "--env", sandbox.KeyHash + "=" + key.KeyHash(), "--volume", sandbox.Root, "--cap-drop", "ALL"}
	for _, one := range add {
		args = append(args, "--cap-add", one)
	}
	if _, err := docker(ctx, append(args, t.image)...); err != nil {
		return err
	}
	address, err := docker(ctx, "inspect", "--format", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", t.name)
	if err != nil {
		return err
	}
	t.client = &sandbox.Client{Base: fmt.Sprintf("http://%s:%d", address, sandbox.Port), Key: key.Key, HTTP: http.DefaultClient, Patience: time.Second}
	health, err := sandbox.CallFor[sandbox.Health](ctx, t.client, "health", struct{}{}, patience)
	if err == nil && health.Protocol != sandbox.Protocol {
		err = fmt.Errorf("the daemon speaks version %d", health.Protocol)
	}
	return err
}

func (t *trial) checkout(ctx context.Context) error {
	for name, content := range project {
		if err := os.WriteFile(filepath.Join(t.dir, name), []byte(content), 0o644); err != nil {
			return err
		}
	}
	bundle := filepath.Join(t.dir, "first.bundle")
	base := ""
	for _, args := range [][]string{
		{"init", "-q", "-b", "main"}, {"add", "-A"}, {"-c", "user.name=a", "-c", "user.email=a@example.com", "commit", "-q", "-m", "first"},
		{"update-ref", "refs/lumi/base", "HEAD"}, {"bundle", "create", "-q", bundle, "refs/lumi/base"}, {"rev-parse", "HEAD"},
	} {
		cmd := exec.CommandContext(ctx, "git", args...)
		cmd.Dir = t.dir
		out, err := cmd.CombinedOutput()
		if err != nil {
			return fmt.Errorf("git %v: %w: %s", args, err, out)
		}
		base = strings.TrimSpace(string(out))
	}
	in := sandbox.Import{Name: "app", URL: "https://gitlab.example.com/group/app.git", Branch: "main", Base: base}
	if _, err := sandbox.Upload[struct{}](ctx, t.client, "import", in, func() (io.ReadCloser, error) { return os.Open(bundle) }); err != nil {
		return err
	}
	return t.says(ctx, "git status --porcelain | wc -l; stat -c %u main.go; git log --format=%s", "0\n1000\nfirst\n")
}

func (t *trial) call() string {
	t.calls++
	return fmt.Sprint("trial:", t.calls)
}

func (t *trial) run(ctx context.Context, text string) (string, error) {
	id := t.call()
	c, err := sandbox.Call[sandbox.Command](ctx, t.client, "start", sandbox.Start{ID: id, Text: text, Dir: "app", Seconds: int(longest.Seconds())})
	for err == nil && c.Running {
		c, err = sandbox.Call[sandbox.Command](ctx, t.client, "follow", sandbox.Follow{ID: id, Last: 20_000, Wait: 20})
	}
	if err == nil && c.Exit != 0 {
		err = fmt.Errorf("%s: exit %d: %s", text, c.Exit, c.Output)
	}
	return string(c.Output), err
}

func (t *trial) says(ctx context.Context, text, want string) error {
	got, err := t.run(ctx, text)
	if err == nil && !strings.HasSuffix(got, want) {
		err = fmt.Errorf("%s: got %q, want %q", text, got, want)
	}
	return err
}

func (t *trial) command(ctx context.Context) error {
	system, err := t.run(ctx, "cat /proc/version")
	if err != nil {
		return err
	}
	fmt.Print("     ", system)
	return t.says(ctx, "id -u; grep CapEff /proc/self/status; touch /usr/x 2>/dev/null || echo refused", "1000\nCapEff:\t0000000000000000\nrefused\n")
}

func (t *trial) files(ctx context.Context) error {
	if _, err := sandbox.Call[struct{}](ctx, t.client, "write", sandbox.Write{Call: t.call(), Path: "app/new/note.txt", Content: []byte("a needle\n"), New: true}); err != nil {
		return err
	}
	read, err := sandbox.Call[sandbox.File](ctx, t.client, "read", sandbox.Path{Path: "app/new/note.txt"})
	if err != nil || string(read.Content) != "a needle\n" {
		return errors.Join(fmt.Errorf("the file reads %q", read.Content), err)
	}
	found, err := sandbox.Call[sandbox.Matches](ctx, t.client, "search", sandbox.Search{Path: "app", Pattern: "needle"})
	if err != nil || found.Count != 1 {
		return errors.Join(fmt.Errorf("the search finds %+v", found), err)
	}
	if _, err := t.run(ctx, "ln -s /etc outside"); err != nil {
		return err
	}
	if _, err := sandbox.Call[sandbox.File](ctx, t.client, "read", sandbox.Path{Path: "app/outside/passwd"}); !sandbox.Is(err, sandbox.Refused) {
		return fmt.Errorf("a link out of the checkout gives %v", err)
	}
	tree, err := sandbox.Call[sandbox.Tree](ctx, t.client, "tree", sandbox.Name{Name: "app"})
	if err == nil && !tree.Changed {
		err = errors.New("the change is not seen")
	}
	return err
}

func (t *trial) docker(ctx context.Context) error {
	if _, err := t.run(ctx, "rm outside; CGO_ENABLED=0 go build -o service . && docker build -q -t own ."); err != nil {
		return err
	}
	return t.says(ctx, "docker run --rm -d --name one own 7000 >/dev/null; for n in $(seq 50); do docker run --rm own ask http://localhost:7000/ 2>/dev/null && break; sleep 0.2; done; docker stop -t 1 one >/dev/null", "hello from 7000")
}

func (t *trial) compose(ctx context.Context) error {
	return t.says(ctx, `docker compose up -d --build >/dev/null 2>&1 || docker compose up -d --build
for port in 8080 9000; do curl -fsS --retry 20 --retry-connrefused --retry-delay 1 http://127.0.0.1:$port/; echo; done
docker compose down -v >/dev/null 2>&1; docker ps -aq | wc -l`, "hello from 8080\nhello from 9000\n0\n")
}

func (t *trial) page(ctx context.Context) error {
	if _, err := sandbox.Call[sandbox.Command](ctx, t.client, "start", sandbox.Start{ID: t.call(), Text: "python3 -m http.server 3000", Dir: "app", Background: true}); err != nil {
		return err
	}
	if _, err := t.run(ctx, "curl -fsS --retry 20 --retry-connrefused --retry-delay 1 -o /dev/null http://127.0.0.1:3000/"); err != nil {
		return err
	}
	shot, err := sandbox.CallFor[sandbox.Media](ctx, t.client, "screenshot", sandbox.Page{Call: t.call(), URL: "http://localhost:3000/", Width: 640, Height: 480}, patience)
	if err != nil {
		return fmt.Errorf("screenshot: %w", err)
	}
	if !strings.Contains(strings.Join(shot.Errors, "\n"), "marker in the console") {
		return fmt.Errorf("the screenshot names the errors %q", shot.Errors)
	}
	if _, err := t.run(ctx, "mkdir .acceptance; ffmpeg -v error -f lavfi -i testsrc=duration=1:size=64x64 .acceptance/film.mp4"); err != nil {
		return err
	}
	film, err := sandbox.CallFor[sandbox.Media](ctx, t.client, "attach", sandbox.Path{Path: "app/.acceptance/film.mp4"}, patience)
	if err != nil {
		return fmt.Errorf("a recording: %w", err)
	}
	for name, signature := range map[string]string{shot.Name: "\x89PNG", film.Name: "ftyp"} {
		raw, err := t.client.Media(ctx, name)
		if err != nil || len(raw) < 100 || !strings.Contains(string(raw[:12]), signature) {
			return errors.Join(fmt.Errorf("%s has %d bytes", name, len(raw)), err)
		}
	}
	return nil
}

func (t *trial) stop(ctx context.Context) error {
	if _, err := docker(ctx, "stop", "--time", "20", t.name); err != nil {
		return err
	}
	code, err := docker(ctx, "inspect", "--format", "{{.State.ExitCode}}", t.name)
	if err == nil && code != "0" && code != "143" {
		err = fmt.Errorf("the daemon ends with status %s", code)
	}
	return err
}
