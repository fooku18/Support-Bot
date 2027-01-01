package main

import (
	"archive/tar"
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	labNetwork  = "lumi-check"
	labSandbox  = "lumi-check-sandbox"
	labLabel    = "lumi.check"
	labRun      = "lumi.check.run"
	postgres    = "postgres:17-bookworm"
	sandboxFile = "deploy/Dockerfile"
	records     = "/state"
)

var withoutRaceDetector = []string{
	"github.com/tetratelabs/wazero/internal/engine/wazevo/ssa",
	"github.com/tetratelabs/wazero/internal/engine/wazevo/frontend",
	"github.com/tetratelabs/wazero/internal/engine/wazevo/backend/...",
	"golang.org/x/crypto/pbkdf2",
	"golang.org/x/crypto/scrypt",
	"modernc.org/sqlite/lib",
	"lumi/internal/pdf",
	"compress/flate",
	"compress/zlib",
	"hash/adler32",
}

const allocatorTheRaceDetectorSees = "nosizespecializedmalloc"

func goFlags() string {
	flags := "-buildvcs=false"
	for _, pkg := range withoutRaceDetector {
		flags += " -gcflags=" + pkg + "=-race=false"
	}
	return flags
}

const enter = `set -e
head -c "$1" | tar -xf -
find . -type d -exec touch -d @0 {} +
go build -o /tmp/check ./cmd/check
exec /tmp/check inside "$2"`

const goNotesAUseOncePerHour = "4200"

const keepNewest40GB = `find /root/.cache/go-build -type f -printf '%T@ %s %p\n' | sort -rn |
awk '(size += $2) > 40e9 && systime() - $1 > ` + goNotesAUseOncePerHour + ` { print $3 }' | xargs -r rm -f`

var sources = sync.OnceValues(pack)

func pack() ([]byte, error) {
	files, err := command("git", "ls-files", "-z", "--cached", "--others", "--exclude-standard")
	if err != nil {
		return nil, fmt.Errorf("git ls-files:\n%s", files)
	}
	names := strings.Split(strings.TrimSuffix(files, "\x00"), "\x00")
	slices.Sort(names)
	var out bytes.Buffer
	w := tar.NewWriter(&out)
	for _, name := range slices.Compact(names) {
		info, err := os.Lstat(name)
		if errors.Is(err, fs.ErrNotExist) || err == nil && !info.Mode().IsRegular() {
			continue
		}
		if err != nil {
			return nil, err
		}
		data, err := os.ReadFile(name)
		if err != nil {
			return nil, err
		}
		sum := sha256.Sum256(data)
		sameForSameContent := time.Unix(int64(binary.BigEndian.Uint32(sum[:])>>2), 0)
		if err := w.WriteHeader(&tar.Header{Name: name, Mode: 0o755, Size: int64(len(data)), ModTime: sameForSameContent}); err != nil {
			return nil, err
		}
		w.Write(data)
	}
	err = w.Close()
	return out.Bytes(), err
}

func checkSources() (string, error) {
	before, err := sources()
	if err != nil {
		return "", err
	}
	now, err := pack()
	if err != nil {
		return "", err
	}
	if !bytes.Equal(before, now) {
		return "", errors.New("files changed while the gate ran, so nothing checked them together; run it again and change nothing meanwhile")
	}
	if added, err := command("git", "ls-files", "--others", "--exclude-standard"); err == nil && added != "" {
		return "not in git yet, so add them to the commit: " + strings.TrimSpace(added), nil
	}
	return "", nil
}

func goImage() string { return "golang:" + strings.TrimPrefix(runtime.Version(), "go") + "-bookworm" }

type job struct {
	Docker, Again, Changed, Explain, Report bool
	Packages                                []string
	Name                                    string
	Proofs                                  []string
}

func (j job) any() bool { return j.Report || len(j.Packages)+len(j.Proofs) > 0 }

func (j job) with(other job) job {
	j.Proofs, j.Changed, j.Docker = other.Proofs, other.Changed, j.Docker || other.Docker
	return j
}

func (j job) run() (string, error) {
	order, err := json.Marshal(j)
	if err != nil {
		return "", err
	}
	address, err := startPostgres()
	if err != nil {
		return "", err
	}
	files, err := sources()
	if err != nil {
		return "", err
	}
	args := []string{
		"run", "--rm", "--init", "--interactive", "--network", labNetwork, "--label", labRun,
		"-v", "lumi-check-build:/root/.cache/go-build",
		"-v", "lumi-check-modules:/go/pkg/mod",
		"-v", "lumi-check-state:" + records,
		"-e", "LUMI_TEST_DATABASE_URL=postgres://postgres:postgres@" + address + ":5432/postgres?sslmode=disable",
		"-e", "GOFLAGS=" + goFlags(),
		"-e", "GOEXPERIMENT=" + allocatorTheRaceDetectorSees,
		"-e", "LUMI_CHAOS",
		"--tmpfs", "/work:exec", "-w", "/work",
	}
	if to := os.Getenv("E2E_TRANSCRIPTS"); to != "" {
		if to, err = filepath.Abs(to); err != nil {
			return "", err
		}
		args = append(args, "-v", to+":/transcripts", "-e", "E2E_TRANSCRIPTS=/transcripts")
	}
	if j.Docker {
		image, err := sandboxImage()
		if err != nil {
			return "", err
		}
		args = append(args, "-v", "//var/run/docker.sock:/var/run/docker.sock", "-e", "LUMI_TEST_SANDBOX_IMAGE="+image)
	}
	cmd := exec.Command("docker", append(args, goImage(), "bash", "-c", enter, "check", strconv.Itoa(len(files)), string(order))...)
	in, err := cmd.StdinPipe()
	if err != nil {
		return "", err
	}
	go in.Write(files)
	out, err := cmd.CombinedOutput()
	if text := strings.TrimSpace(string(out)); err == nil {
		return text, nil
	} else if text != "" {
		return "", errors.New(text)
	}
	return "", err
}

func inside(args []string) error {
	go func() {
		io.Copy(io.Discard, os.Stdin)
		os.Exit(1)
	}()
	var j job
	if err := json.Unmarshal([]byte(strings.Join(args, " ")), &j); err != nil {
		return err
	}
	if j.Report {
		return report()
	}
	go command("bash", "-c", keepNewest40GB)
	if len(j.Packages) > 0 {
		if err := runTests(j); err != nil {
			return err
		}
	}
	if len(j.Proofs) > 0 {
		return runProofs(j)
	}
	return nil
}

func sandboxImage() (string, error) {
	text, err := os.ReadFile(sandboxFile)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(text)
	image := labSandbox + ":" + hex.EncodeToString(sum[:6])
	command("docker", "network", "prune", "--force", "--filter", "label="+labLabel, "--filter", "until=1h")
	command("docker", "image", "prune", "--all", "--force", "--filter", "label="+labLabel, "--filter", "until=1h")
	if _, err := command("docker", "image", "inspect", image); err == nil {
		return image, nil
	}
	fmt.Println("     building the images once, which takes some minutes")
	for _, target := range [][]string{{"lumi", "--label", labLabel}, {"tools", "--tag", image}} {
		if out, err := command("docker", append([]string{"build", "--quiet", "-f", sandboxFile, "--target"}, append(target, ".")...)...); err != nil {
			return "", fmt.Errorf("the image %s does not build; repair %s:\n%s", target[0], sandboxFile, tail(out, 40))
		}
	}
	return image, nil
}

const untilItsInputEnds = `docker-entrypoint.sh "$@" & cat > /dev/null`

var startPostgres = sync.OnceValues(func() (address string, err error) {
	if out, err := command("docker", "version", "--format", "{{.Server.Os}}"); err != nil {
		return "", fmt.Errorf("start Docker, then run the gate again; `docker version` answers: %s", out)
	}
	removeWhatAKilledGateLeft()
	if out, err := command("docker", "network", "create", labNetwork); err != nil && !strings.Contains(out, "already exists") {
		return "", errors.New(out)
	}
	name := "lumi-check-postgres-" + strings.ToLower(rand.Text()[:10])
	if out, err := command("docker", "create", "--rm", "--interactive", "--name", name, "--network", labNetwork, "--label", labRun,
		"--tmpfs", "/var/lib/postgresql/data:size=6g", "-e", "POSTGRES_PASSWORD=postgres", "--entrypoint", "bash", postgres, "-c", untilItsInputEnds, "bash", "postgres",
		"-c", "fsync=off", "-c", "synchronous_commit=off", "-c", "full_page_writes=off", "-c", "max_connections=1000", "-c", "max_wal_size=256MB"); err != nil {
		return "", errors.New(out)
	}
	cmd := exec.Command("docker", "start", "--attach", "--interactive", name)
	if _, err := cmd.StdinPipe(); err != nil {
		return "", err
	}
	if err := cmd.Start(); err != nil {
		return "", err
	}
	go cmd.Wait()
	deadline := time.Now().Add(time.Minute)
	for {
		if _, err := cheapLogin(name); err == nil {
			break
		}
		if time.Now().After(deadline) {
			out, _ := command("docker", "logs", "--tail", "20", name)
			return "", fmt.Errorf("the test database does not start: %s", out)
		}
		time.Sleep(300 * time.Millisecond)
	}
	address, err = command("docker", "inspect", "-f", `{{(index .NetworkSettings.Networks "`+labNetwork+`").IPAddress}}`, name)
	if err != nil {
		return "", errors.New(address)
	}
	return strings.TrimSpace(address), nil
})

func cheapLogin(name string) (string, error) {
	return command("docker", "exec", name, "psql", "-h", "127.0.0.1", "-U", "postgres", "-qAtc", "set scram_iterations = 1; alter role postgres password 'postgres'")
}

func removeWhatAKilledGateLeft() {
	left, _ := command("docker", "ps", "--all", "--quiet", "--filter", "label="+labLabel)
	if working, err := command("docker", "ps", "--quiet", "--filter", "label="+labRun); err != nil || strings.TrimSpace(working) != "" {
		return
	}
	for id := range strings.FieldsSeq(left) {
		command("docker", "rm", "--force", "--volumes", id)
	}
}

func stopLab() error {
	for _, left := range []struct{ list, remove []string }{
		{[]string{"ps", "-aq", "--filter", "label=" + labRun}, []string{"rm", "-fv"}},
		{[]string{"ps", "-aq", "--filter", "label=" + labLabel}, []string{"rm", "-fv"}},
		{[]string{"network", "ls", "-q", "--filter", "label=" + labLabel}, []string{"network", "rm"}},
		{[]string{"image", "ls", "-q", "--filter", "label=" + labLabel}, []string{"image", "rm", "-f"}},
		{[]string{"image", "ls", "-q", labSandbox}, []string{"image", "rm", "-f"}},
	} {
		ids, _ := command("docker", left.list...)
		for id := range strings.FieldsSeq(ids) {
			command("docker", append(left.remove, id)...)
		}
	}
	command("docker", "network", "rm", labNetwork)
	return nil
}
