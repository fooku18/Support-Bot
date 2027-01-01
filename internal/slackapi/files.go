package slackapi

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"time"

	"lumi/internal/slacktransport"
)

type File struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	MIME     string `json:"mimetype"`
	Mode     string `json:"mode"`
	Access   string `json:"file_access"`
	External bool   `json:"is_external"`
	Size     int    `json:"size"`
	Download string `json:"url_private_download"`
	Private  string `json:"url_private"`
}

func (f File) Deleted() bool { return f.Mode == "tombstone" }

func (f File) OnlyID() bool { return f.Access == "check_file_info" }

func (c *Client) File(ctx context.Context, id string) (File, error) {
	var out struct{ File File }
	err := c.read(ctx, "files.info", slacktransport.Params{"file": id}, &out)
	return out.File, err
}

func (c *Client) FileDeleted(ctx context.Context, id string) (bool, error) {
	f, err := c.File(ctx, id)
	if IsGone(f, err) {
		return true, nil
	}
	return false, err
}

func IsGone(f File, err error) bool {
	code := slacktransport.Code(err)
	return code == "file_not_found" || code == "file_deleted" || err == nil && f.Deleted()
}

const (
	fileHost     = "files.slack.com"
	downloadTime = 90 * time.Second
	mostHops     = 3
)

type refusal struct{ error }

func (r refusal) Unwrap() error { return r.error }

func IsRefused(err error) bool {
	_, refused := errors.AsType[refusal](err)
	return refused || slacktransport.Refused(err)
}

var errElsewhere = errors.New("the file is not on " + fileHost)

func onFileHost(u *url.URL) error {
	if u.Scheme != "https" || u.Host != fileHost || u.User != nil {
		return errElsewhere
	}
	return nil
}

func (c *Client) Fetch(ctx context.Context, f File) ([]byte, error) {
	address := f.Download
	if address == "" {
		address = f.Private
	}
	target, err := url.Parse(address)
	if err != nil {
		return nil, refusal{errors.New("the file has no usable address")}
	}
	if err := onFileHost(target); err != nil {
		return nil, refusal{err}
	}
	ctx, cancel := context.WithTimeout(ctx, downloadTime)
	defer cancel()
	data, again, err := c.download(ctx, target.String(), f.Size)
	if err != nil && again && ctx.Err() == nil {
		data, again, err = c.download(ctx, target.String(), f.Size)
	}
	if err != nil && !again {
		err = refusal{err}
	}
	return data, err
}

func (c *Client) download(ctx context.Context, address string, size int) (data []byte, again bool, err error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, address, nil)
	if err != nil {
		return nil, false, errors.New("the file has no usable address")
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	client := *c.transport.HTTP
	client.CheckRedirect = func(r *http.Request, via []*http.Request) error {
		if len(via) > mostHops {
			return errElsewhere
		}
		return onFileHost(r.URL)
	}
	res, err := client.Do(req)
	if errors.Is(err, errElsewhere) {
		return nil, false, errElsewhere
	}
	if err != nil {
		return nil, true, errors.New("download: no connection")
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return nil, res.StatusCode >= 500 || res.StatusCode == http.StatusTooManyRequests, fmt.Errorf("download: HTTP %d", res.StatusCode)
	}
	data, err = io.ReadAll(io.LimitReader(res.Body, int64(size)+1))
	if err != nil {
		return nil, true, errors.New("download: the connection broke")
	}
	if len(data) != size {
		return nil, false, errors.New("download: the file does not have the size Slack named")
	}
	return data, false, nil
}
