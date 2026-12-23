package depot

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"strings"
)

const largestText = 1 << 20

func (w *Work) Texts(ctx context.Context, see func(path, text string)) error {
	var ask bytes.Buffer
	var paths []string
	for _, c := range w.Changes {
		if c.Mode == "100644" || c.Mode == "100755" {
			fmt.Fprintf(&ask, "%s:%s\n", w.Commit, c.Path)
			paths = append(paths, c.Path)
		}
	}
	ctx, cancel := context.WithTimeout(ctx, longestCheck)
	defer cancel()
	cmd := bounded(ctx, w.Dir, "cat-file", "--batch=%(objectsize)")
	cmd.Stdin = &ask
	out, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	from := bufio.NewReader(out)
	for _, path := range paths {
		if err = one(from, path, see); err != nil {
			cancel()
			break
		}
	}
	return errors.Join(err, cmd.Wait())
}

func one(from *bufio.Reader, path string, see func(path, text string)) error {
	var size int64
	if _, err := fmt.Fscanf(from, "%d\n", &size); err != nil {
		return fmt.Errorf("git does not show %s: %w", path, err)
	}
	if size > largestText {
		_, err := io.CopyN(io.Discard, from, size+1)
		return err
	}
	raw := make([]byte, size+1)
	if _, err := io.ReadFull(from, raw); err != nil {
		return err
	}
	if raw = raw[:size]; bytes.IndexByte(raw, 0) < 0 {
		see(path, string(raw))
	}
	return nil
}

func (w *Work) New(ctx context.Context, lines []string) ([]string, error) {
	if len(lines) == 0 {
		return nil, nil
	}
	cmd := command(ctx, w.Dir, "grep", "-F", "-I", "-h", "-o", "-f", "-", w.Base)
	cmd.Stdin = strings.NewReader(strings.Join(lines, "\n") + "\n")
	raw, err := output(cmd)
	if exit, ok := errors.AsType[*exec.ExitError](err); err != nil && (!ok || exit.ExitCode() != 1) {
		return nil, err
	}
	known := map[string]bool{}
	for text := range strings.Lines(string(raw)) {
		known[strings.TrimSuffix(text, "\n")] = true
	}
	var out []string
	for _, l := range lines {
		if !known[l] {
			out = append(out, l)
		}
	}
	return out, nil
}
