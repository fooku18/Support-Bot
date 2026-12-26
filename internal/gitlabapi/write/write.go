package write

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/url"
	"strings"
	"time"

	"lumi/internal/gitlabapi"
	"lumi/internal/rest"
)

const (
	service       = "GitLab"
	longestUpload = 2 * time.Minute
	mostAnswer    = 4 << 20
)

type Client struct {
	web   *http.Client
	base  string
	token string
}

func New(web *http.Client, host, token string) *Client {
	return &Client{web, "https://" + host + "/api/v4", token}
}

type Refused struct {
	Status int
	Reason string
}

func (r *Refused) Error() string {
	why := ""
	if r.Reason != "" {
		why = ": " + r.Reason
	}
	switch {
	case r.Status < 400:
		return "GitLab sent a redirect to another address, which is not followed"
	case r.Status == http.StatusUnauthorized:
		return "GitLab refuses the access token (wrong, expired or revoked). An administrator has to enter a new one"
	case r.Status == http.StatusForbidden && strings.HasPrefix(r.Reason, "insufficient_scope"):
		return "GitLab refused it because the access token lacks the scope api. An administrator has to enter a token that has it"
	case r.Status == http.StatusTooManyRequests:
		return "GitLab's rate limit is reached; try again later"
	}
	return fmt.Sprintf("GitLab refused it (HTTP %d)%s", r.Status, why)
}

func (r *Refused) Conflict() bool { return r.Status == http.StatusConflict }

func failed(err error) error {
	no, ok := errors.AsType[*rest.Error](err)
	if ok && no.Status < 500 && no.Status != http.StatusRequestTimeout {
		return &Refused{no.Status, no.Says}
	}
	return err
}

type Request struct {
	Source       string `json:"source_branch"`
	Target       string `json:"target_branch"`
	Title        string `json:"title"`
	Description  string `json:"description"`
	RemoveSource bool   `json:"remove_source_branch"`
}

type Change struct {
	Title       string  `json:"title,omitempty"`
	Description string  `json:"description,omitempty"`
	State       string  `json:"state_event,omitempty"`
	Lock        *int64  `json:"lock_version,omitempty"`
	Reviewers   []int64 `json:"reviewer_ids,omitempty"`
}

func (c *Client) Create(ctx context.Context, project int64, r Request) (gitlabapi.MergeRequest, error) {
	return send[gitlabapi.MergeRequest](ctx, c, http.MethodPost, fmt.Sprintf("/projects/%d/merge_requests", project), r, "a merge request")
}

func (c *Client) Update(ctx context.Context, project, iid int64, change Change) (gitlabapi.MergeRequest, error) {
	return send[gitlabapi.MergeRequest](ctx, c, http.MethodPut, fmt.Sprintf("/projects/%d/merge_requests/%d", project, iid), change, "a merge request")
}

type said struct {
	Body     string              `json:"body"`
	Position *gitlabapi.Position `json:"position,omitempty"`
}

func (c *Client) Reply(ctx context.Context, project, iid int64, discussion, body string) (gitlabapi.Comment, error) {
	return send[gitlabapi.Comment](ctx, c, http.MethodPost, fmt.Sprintf("/projects/%d/merge_requests/%d/discussions/%s/notes", project, iid, url.PathEscape(discussion)), said{Body: body}, "a comment")
}

func (c *Client) Discuss(ctx context.Context, project, iid int64, body string, at *gitlabapi.Position) (gitlabapi.Discussion, error) {
	return send[gitlabapi.Discussion](ctx, c, http.MethodPost, fmt.Sprintf("/projects/%d/merge_requests/%d/discussions", project, iid), said{body, at}, "a discussion")
}

func (c *Client) Comment(ctx context.Context, project, iid int64, body string) (gitlabapi.Comment, error) {
	return send[gitlabapi.Comment](ctx, c, http.MethodPost, fmt.Sprintf("/projects/%d/merge_requests/%d/notes", project, iid), said{Body: body}, "a comment")
}

func (c *Client) Done(ctx context.Context, todo int64) error {
	_, err := send[gitlabapi.Todo](ctx, c, http.MethodPost, fmt.Sprintf("/todos/%d/mark_as_done", todo), nil, "a to-do")
	return err
}

func send[T gitlabapi.Thing](ctx context.Context, c *Client, method, path string, body any, what string) (T, error) {
	api := rest.Client{HTTP: c.web, Service: service, Base: c.base, Auth: http.Header{"Private-Token": {c.token}}}
	var got T
	if _, err := api.Do(ctx, rest.Request{Method: method, Path: path, Body: body, Once: true}, &got); err != nil {
		return got, failed(err)
	}
	if !got.Named() {
		return got, api.Lacks(what)
	}
	return got, nil
}

type Uploaded struct {
	Markdown string `json:"markdown"`
	Path     string `json:"full_path"`
}

func (c *Client) Upload(ctx context.Context, project int64, name string, data []byte) (Uploaded, error) {
	var body bytes.Buffer
	form := multipart.NewWriter(&body)
	part, err := form.CreateFormFile("file", name)
	if err == nil {
		_, err = part.Write(data)
	}
	if err = errors.Join(err, form.Close()); err != nil {
		return Uploaded{}, err
	}
	limited, cancel := context.WithTimeout(ctx, longestUpload)
	defer cancel()
	req, err := http.NewRequestWithContext(limited, http.MethodPost, fmt.Sprintf("%s/projects/%d/uploads", c.base, project), &body)
	if err != nil {
		return Uploaded{}, err
	}
	req.Header.Set("Content-Type", form.FormDataContentType())
	req.Header.Set("Private-Token", c.token)
	web := *c.web
	web.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	res, err := web.Do(req)
	if err != nil {
		return Uploaded{}, rest.Lost(ctx, service, err)
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode > 299 {
		return Uploaded{}, failed(rest.Failure(service, res))
	}
	var got Uploaded
	if err := json.NewDecoder(io.LimitReader(res.Body, mostAnswer)).Decode(&got); err != nil || got.Markdown == "" {
		return got, errors.New("GitLab gave an answer without the address of the file")
	}
	return got, nil
}
