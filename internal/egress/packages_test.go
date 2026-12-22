package egress

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/gzip"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"lumi/internal/spec"
)

func tarball(t *testing.T, files map[string]string) []byte {
	var out bytes.Buffer
	packed := gzip.NewWriter(&out)
	archive := tar.NewWriter(packed)
	for name, content := range files {
		if err := archive.WriteHeader(&tar.Header{Name: name, Mode: 0o644, Size: int64(len(content))}); err != nil {
			t.Fatal(err)
		}
		io.WriteString(archive, content)
	}
	archive.Close()
	packed.Close()
	return out.Bytes()
}

func zipped(t *testing.T, files map[string]string) []byte {
	var out bytes.Buffer
	archive := zip.NewWriter(&out)
	for name, content := range files {
		w, err := archive.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		io.WriteString(w, content)
	}
	archive.Close()
	return out.Bytes()
}

func packages(t *testing.T, repository string) http.HandlerFunc {
	npm := tarball(t, map[string]string{"package/package.json": `{"name":"lumi-fake","version":"1.0.0"}`, "package/index.js": "module.exports = 'installed'"})
	wheel := zipped(t, map[string]string{
		"lumi_fake.py": "x = 'installed'", "lumi_fake-1.0.dist-info/METADATA": "Metadata-Version: 2.1\nName: lumi-fake\nVersion: 1.0\n",
		"lumi_fake-1.0.dist-info/WHEEL": "Wheel-Version: 1.0\nRoot-Is-Purelib: true\nTag: py3-none-any\n", "lumi_fake-1.0.dist-info/RECORD": "",
	})
	module := zipped(t, map[string]string{"example.com/lumi/fake@v1.0.0/go.mod": "module example.com/lumi/fake\n", "example.com/lumi/fake@v1.0.0/fake.go": "package fake\n"})
	npmData, _ := json.Marshal(map[string]any{"name": "lumi-fake", "dist-tags": map[string]string{"latest": "1.0.0"}, "versions": map[string]any{"1.0.0": map[string]any{
		"name": "lumi-fake", "version": "1.0.0", "dist": map[string]string{"tarball": "https://registry.npmjs.org/lumi-fake/-/lumi-fake-1.0.0.tgz", "shasum": fmt.Sprintf("%x", sha1.Sum(npm))}}}})
	content := map[string][]byte{
		"registry.npmjs.org/lumi-fake": npmData, "registry.npmjs.org/lumi-fake/-/lumi-fake-1.0.0.tgz": npm,
		"pypi.org/simple/lumi-fake/":                              []byte(`<a href="https://files.pythonhosted.org/lumi_fake-1.0-py3-none-any.whl">lumi_fake-1.0-py3-none-any.whl</a>`),
		"files.pythonhosted.org/lumi_fake-1.0-py3-none-any.whl":   wheel,
		"proxy.golang.org/example.com/lumi/fake/@v/v1.0.0.info":   []byte(`{"Version":"v1.0.0","Time":"2026-01-01T00:00:00Z"}`),
		"proxy.golang.org/example.com/lumi/fake/@v/v1.0.0.mod":    []byte("module example.com/lumi/fake\n"),
		"proxy.golang.org/example.com/lumi/fake/@v/v1.0.0.zip":    module,
		"files.example.com/plain.txt":                             []byte("installed"),
		"deb.example.com/dists/stable/InRelease":                  []byte("Origin: lumi-fake\nSuite: stable\nCodename: stable\nDate: Tue, 22 Dec 2026 00:00:00 UTC\nArchitectures: amd64\nComponents: main\n"),
		"deb.example.com/dists/stable/main/binary-amd64/Packages": {},
	}
	git := http.StripPrefix("/git", http.FileServer(http.Dir(repository)))
	return func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/git/") {
			git.ServeHTTP(w, r)
			return
		}
		found, ok := content[r.Host+r.URL.Path]
		if !ok {
			http.NotFound(w, r)
			return
		}
		if strings.HasSuffix(r.URL.Path, "/") {
			w.Header().Set("Content-Type", "text/html")
		}
		http.ServeContent(w, r, "", time.Time{}, bytes.NewReader(found))
	}
}

func TestDeveloperTools(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("the tools take the test's certificate from the environment on Linux only")
	}
	t.Parallel()
	spec.Covers(t, "EGR-2", "EGR-16")
	home := t.TempDir()
	g := newRegistry(t)
	i := g.internet
	ca := filepath.Join(home, "ca.pem")
	g.write(ca, i.ca.CA())
	bare := filepath.Join(home, "project.git")
	for _, name := range []string{"registry.npmjs.org", "pypi.org", "files.pythonhosted.org", "proxy.golang.org", "files.example.com", "deb.example.com"} {
		i.Point(name, packagesAt)
	}
	i.site(packagesAt+":443", packages(t, home))
	i.site(packagesAt+":80", packages(t, home))
	env := g.env()
	env["EGRESS_HOSTS"] = "registry.npmjs.org pypi.org files.pythonhosted.org proxy.golang.org files.example.com files.example.com:80 deb.example.com:80"
	b := start(i, env)
	proxy := "http://" + b.address
	run := func(dir string, extra []string, program string, args ...string) (string, error) {
		cmd := exec.CommandContext(t.Context(), program, args...)
		cmd.Dir = dir
		cmd.Env = append([]string{
			"PATH=" + os.Getenv("PATH"), "HOME=" + home, "HTTPS_PROXY=" + proxy, "HTTP_PROXY=" + proxy, "https_proxy=" + proxy, "http_proxy=" + proxy,
			"SSL_CERT_FILE=" + ca, "CURL_CA_BUNDLE=" + ca, "GIT_SSL_CAINFO=" + ca, "NODE_EXTRA_CA_CERTS=" + ca, "PIP_CERT=" + ca, "PIP_ROOT_USER_ACTION=ignore",
			"GOPROXY=https://proxy.golang.org", "GOSUMDB=off", "GOFLAGS=-modcacherw", "GOTOOLCHAIN=local", "GIT_TERMINAL_PROMPT=0",
		}, extra...)
		out, err := cmd.CombinedOutput()
		return string(out), err
	}
	if _, err := exec.LookPath("git"); err == nil {
		work := filepath.Join(home, "work")
		for _, args := range [][]string{
			{"init", "-q", work}, {"-C", work, "-c", "user.name=a", "-c", "user.email=a@example.com", "commit", "-q", "--allow-empty", "-m", "installed"},
			{"clone", "-q", "--bare", work, bare}, {"-C", bare, "update-server-info"},
		} {
			if out, err := run(home, nil, "git", args...); err != nil {
				t.Fatalf("git %v: %v\n%s", args, err, out)
			}
		}
	}
	apt := func(address string) []string {
		list := filepath.Join(t.TempDir(), "sources.list")
		g.write(list, []byte("deb [trusted=yes arch=amd64] "+address+" stable main\n"))
		return []string{"update", "-o", "Dir::Etc::SourceList=" + list, "-o", "Dir::Etc::SourceParts=/dev/null", "-o", "Dir::State::Lists=" + t.TempDir(), "-o", "Dir::Cache=" + t.TempDir(), "-o", "Acquire::Retries=0", "-o", "APT::Sandbox::User=root"}
	}
	const denied = "egress denied other.example.com:443"
	for _, tool := range []struct {
		name          string
		allowed       []string
		refused       []string
		refusedEnv    string
		shows, orElse string
	}{
		{name: "go", allowed: []string{"mod", "download", "example.com/lumi/fake@v1.0.0"}, refused: []string{"mod", "download", "example.com/lumi/fake@v1.0.1"}, refusedEnv: "GOPROXY=https://other.example.com", shows: denied},
		{name: "curl", allowed: []string{"-sSf", "https://files.example.com/plain.txt"}, refused: []string{"-sSfv", "https://other.example.com/"}, shows: denied},
		{name: "wget", allowed: []string{"-q", "-O-", "http://files.example.com/plain.txt"}, refused: []string{"-O-", "http://other.example.com/"}, shows: "egress denied other.example.com:80"},
		{name: "git", allowed: []string{"clone", "-q", "https://files.example.com/git/project.git", "clone"}, refused: []string{"ls-remote", "https://other.example.com/x.git"}, shows: "response 403", orElse: "HTTP code 403"},
		{name: "npm", allowed: []string{"install", "lumi-fake", "--no-audit", "--no-fund"}, refused: []string{"install", "lumi-fake", "--registry=https://other.example.com", "--fetch-retries=0"}, shows: denied, orElse: "403"},
		{name: "pip", allowed: []string{"install", "--target", "pip", "lumi-fake"}, refused: []string{"install", "--retries=1", "--index-url=https://other.example.com/simple", "lumi-fake"}, shows: denied},
		{name: "apt-get", allowed: apt("http://deb.example.com"), refused: append(apt("http://other.example.com"), "-o", "APT::Update::Error-Mode=any"), shows: "egress denied other.example.com:80"},
	} {
		if _, err := exec.LookPath(tool.name); err != nil {
			continue
		}
		dir := t.TempDir()
		if out, err := run(dir, nil, tool.name, tool.allowed...); err != nil {
			t.Errorf("%s: %v\n%s", tool.name, err, out)
		}
		out, err := run(dir, []string{tool.refusedEnv}, tool.name, tool.refused...)
		if err == nil || !strings.Contains(out, tool.shows) && (tool.orElse == "" || !strings.Contains(out, tool.orElse)) {
			t.Errorf("%s against a host that is not listed: %v\n%s", tool.name, err, out)
		}
		t.Logf("%s shows:\n%s", tool.name, out)
	}
	if _, err := exec.LookPath("docker"); err == nil && os.Getenv("LUMI_TEST_DOCKER_CLIENT") != "" {
		inspectWithDocker(g, env, func(args ...string) (string, error) { return run(home, nil, "docker", args...) })
	}
}

func inspectWithDocker(g *privateRegistry, env map[string]string, docker func(...string) (string, error)) {
	trusted := filepath.Join("/etc/docker/certs.d", images)
	if err := os.MkdirAll(trusted, 0o755); err != nil {
		g.t.Fatal(err)
	}
	cert, err := os.ReadFile(env["REGISTRY_PROXY_TLS_CERT_FILE"])
	if err != nil {
		g.t.Fatal(err)
	}
	g.write(filepath.Join(trusted, "ca.crt"), cert)
	const kind = "application/vnd.docker.distribution.manifest.v2+json"
	g.set(func() {
		g.layer = []byte(`{"architecture":"amd64","os":"linux","rootfs":{"type":"layers","diff_ids":[]}}`)
		g.manifest = func(w http.ResponseWriter, r *http.Request) bool {
			if strings.Contains(r.URL.Path, "/blobs/") {
				return false
			}
			text := fmt.Sprintf(`{"schemaVersion":2,"mediaType":%q,"config":{"mediaType":"application/vnd.docker.container.image.v1+json","size":%d,"digest":%q},"layers":[]}`, kind, len(g.layer), g.digest())
			w.Header().Set("Content-Type", kind)
			w.Header().Set("Docker-Content-Digest", fmt.Sprintf("sha256:%x", sha256.Sum256([]byte(text))))
			io.WriteString(w, text)
			return true
		}
	})
	if out, err := docker("manifest", "inspect", "-v", images+"/group/images/web:latest"); err != nil || !strings.Contains(out, g.digest()) || !strings.Contains(out, `"architecture": "amd64"`) {
		g.t.Errorf("docker: %v\n%s", err, out)
	}
	out, err := docker("manifest", "inspect", images+"/secret/web:latest")
	if err == nil || !strings.Contains(out, "the registry proxy does not serve secret/web: not under an allowed prefix") {
		g.t.Errorf("docker, for an image that is not allowed: %v\n%s", err, out)
	}
	g.t.Logf("docker shows:\n%s", out)
}
