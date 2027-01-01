//go:build linux

package daemon

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"lumi/internal/sandbox"
)

const (
	attachments  = ".attachments"
	longestNamed = 150
)

var (
	fileID    = regexp.MustCompile(`^[A-Z0-9]{1,40}$`)
	unfitting = regexp.MustCompile(`[^A-Za-z0-9._-]+`)
)

func (d *Daemon) attachment(_ context.Context, raw []byte, r *http.Request) (any, error) {
	var in sandbox.Attachment
	if err := json.Unmarshal(raw, &in); err != nil || !fileID.MatchString(in.ID) {
		return nil, fail(sandbox.Invalid, "a file of the thread needs its ID")
	}
	aside, err := d.receive(r)
	if err != nil {
		return nil, err
	}
	defer os.Remove(aside)
	name := unfitting.ReplaceAllString(in.Name, "-")
	name = in.ID + "-" + cmp.Or(name[max(0, len(name)-longestNamed):], "file")
	d.importing.Lock()
	defer d.importing.Unlock()
	dir := filepath.Join(d.root, attachments)
	there, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	for _, e := range there {
		if strings.HasPrefix(e.Name(), in.ID+"-") && e.Name() != name {
			err = errors.Join(err, os.Remove(filepath.Join(dir, e.Name())))
		}
	}
	at := filepath.Join(dir, name)
	return sandbox.Attached{Path: at}, errors.Join(err, os.Rename(aside, at))
}
