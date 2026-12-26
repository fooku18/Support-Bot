package gitlabtool

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"path"
	"regexp"
	"slices"
	"strings"

	"lumi/internal/gitlabapi"
	"lumi/internal/tool"
)

const sensitiveNote = "sensitive file (.env, private key, .netrc or .npmrc): its content is not returned"

var (
	secretFile = regexp.MustCompile(`^(\.env(\..*)?|.*\.(pem|key|p12)|id_rsa.*|\.netrc|\.npmrc)$`)
	templates  = []string{".env.example", ".env.sample", ".env.template"}
)

func Sensitive(file string) bool {
	name := strings.ToLower(path.Base(file))
	return secretFile.MatchString(name) && !slices.Contains(templates, name)
}

type fileAnswer struct {
	gitlabapi.File
	Content   *string `json:"content"`
	Note      string  `json:"content_note,omitempty"`
	Binary    bool    `json:"binary,omitempty"`
	StartLine int     `json:"start_line,omitempty"`
	Lines     int     `json:"total_lines,omitempty"`
}

func file(ctx context.Context, g *gitlabapi.Client, in args) (answer, error) {
	if Sensitive(in.text("file_path")) {
		return answer{}, errors.New("get_repository_file refused: " + sensitiveNote)
	}
	at, err := in.fill("projects/:project/repository/files/:file_path")
	if err != nil {
		return answer{}, err
	}
	found, err := gitlabapi.One[gitlabapi.File](ctx, g, in.query("ref"), at...)
	if err != nil {
		return answer{}, err
	}
	a, f, raw := answer{}, fileAnswer{File: found}, found.Content
	f.File.Content = nil
	if binary(raw) {
		f.Binary, f.Note = true, "binary file content is not returned as text"
		a.Data = f
		return a, nil
	}
	lines := strings.SplitAfter(string(raw), "\n")
	if lines[len(lines)-1] == "" {
		lines = lines[:len(lines)-1]
	}
	first := in.number("start_line", 1)
	if first > max(len(lines), 1) {
		return answer{}, fmt.Errorf("the file has only %d lines", len(lines))
	}
	last, size := first-1, 0
	for last < len(lines) {
		if size += widthOf(lines[last]); size > maxFile {
			break
		}
		last++
	}
	text := strings.Join(lines[first-1:last], "")
	if last < first && len(lines) > 0 {
		text = cut(lines[last], maxFile)
		last = first
		a.warn("line %d alone is longer than one result, and its end is cut", first)
	}
	f.Content, f.StartLine, f.Lines = &text, first, len(lines)
	if last < len(lines) {
		a.warn("lines %d-%d of %d are here; read on with start_line %d", first, last, len(lines), last+1)
	}
	if strings.HasPrefix(text, "version https://git-lfs.github.com/spec/") {
		a.warn("this is only a pointer: the content of the file is stored in Git LFS and cannot be read here")
	}
	a.Data = f
	return a, nil
}

func binary(content []byte) bool {
	sample := content[:min(len(content), 8000)]
	strange := 0
	for _, b := range sample {
		if b == 0 {
			return true
		}
		if b < 9 || b > 13 && b < 32 && b != 27 {
			strange++
		}
	}
	return strange*10 > len(sample)*3
}

func diffs(ctx context.Context, g *gitlabapi.Client, in args) (answer, error) {
	var withheld, missing int
	a, err := list(ctx, g, in, "projects/:project/merge_requests/:merge_request_iid/diffs", url.Values{}, func(d *gitlabapi.Diff) {
		switch {
		case Sensitive(d.OldPath) || Sensitive(d.NewPath):
			d.Diff = nil
			withheld++
		case d.Diff == nil || *d.Diff == "":
			if d.TooLarge || d.Collapsed {
				d.Diff = nil
				missing++
			}
		default:
			text := cut(*d.Diff, maxPatch)
			d.Diff = &text
		}
	})
	if withheld > 0 {
		a.warn("the diff of each sensitive file (.env, private key, .netrc or .npmrc) was withheld: %d on this page; their paths stay", withheld)
	}
	if missing > 0 {
		a.warn("GitLab leaves out the diff of each file with too_large or collapsed: %d on this page; these files did change, read them with get_repository_file at both refs", missing)
	}
	return a, err
}

type blobAnswer struct {
	gitlabapi.Blob
	Data     string `json:"data,omitempty"`
	Withheld string `json:"withheld,omitempty"`
}

func search(ctx context.Context, g *gitlabapi.Client, in args) (answer, error) {
	path, where := "search", in.text("scope")
	if in["project"] != nil {
		path = "projects/:project/search"
		if where == "projects" {
			return answer{}, errors.New("scope must be one of issues, merge_requests, blobs, commits (with project)")
		}
	}
	query := in.query("scope", "search")
	switch where {
	case "projects":
		return projectsWith(ctx, g, in, "archived", "false")
	case "issues":
		return list(ctx, g, in, path, query, issueRow)
	case "merge_requests":
		return list(ctx, g, in, path, query, mergeRequestRow)
	case "commits":
		return list(ctx, g, in, path, query, func(c *gitlabapi.Commit) {
			c.Message, c.AuthorEmail, c.CommittedDate, c.ParentIDs = "", "", "", nil
		})
	}
	return blobs(ctx, g, in, path, query)
}

func blobs(ctx context.Context, g *gitlabapi.Client, in args, path string, query url.Values) (answer, error) {
	withheld, seen := 0, 0
	a, err := list(ctx, g, in, path, query, func(b *blobAnswer) {
		seen++
		if Sensitive(b.Path) || Sensitive(b.Filename) {
			b.Data, b.StartLine, b.Withheld = "", 0, sensitiveNote
			withheld++
		}
		b.Data = cut(b.Data, maxMatch)
	})
	if withheld > 0 {
		a.warn("matches in sensitive files (.env, private key, .netrc or .npmrc) were withheld: %d on this page; their paths stay", withheld)
	}
	if err == nil && seen == 0 && in["project"] != nil && in.number("page", 1) == 1 {
		a.warn("blob search does not index every file; list_repository_tree lists this project")
	}
	return a, err
}

const keyEnd = `-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----`

var cutKey = regexp.MustCompile(`(?s)^(.*?)` + keyEnd)

func jobLog(ctx context.Context, g *gitlabapi.Client, in args) (tool.Result, error) {
	if err := in.named("project"); err != nil {
		return tool.Result{}, err
	}
	project, job := in.text("project"), int64(in.number("job_id", 0))
	var log gitlabapi.Log
	var err error
	switch {
	case in["head"] == true && in["offset"] != nil:
		return tool.Result{}, errors.New("give either head or offset, not both")
	case in["head"] == true || in["offset"] != nil:
		log, err = g.LogFrom(ctx, project, job, int64(in.number("offset", 0)), maxLog)
	default:
		log, err = g.LogEnd(ctx, project, job, maxLog)
	}
	if err != nil {
		return tool.Result{}, err
	}
	return tool.Result{Text: written(log)}, nil
}

func written(log gitlabapi.Log) string {
	text := gitlabapi.Readable(log.Text)
	if m := cutKey.FindStringSubmatch(text); log.From > 0 && m != nil && !strings.Contains(m[1], "-----BEGIN ") {
		text = "[private key withheld]" + text[len(m[0]):]
	}
	total := fmt.Sprint(log.Total)
	if log.Total < 0 {
		total = "more"
	}
	head := []string{fmt.Sprintf("bytes %d-%d of %s, truncated: %v", log.From, log.To, total, log.From > 0 || log.More)}
	switch {
	case log.Total == 0:
		head = append(head, "the log is empty")
	case log.From == log.To:
		head = append(head, "the log ends here")
	case log.Text == "":
		head = append(head, "no whole line is in this part, so its text is left out")
	}
	if log.From > 0 {
		head = append(head, fmt.Sprintf("what comes before: call with offset %d, or with head: true for the beginning", max(0, log.From-maxLog)))
	}
	if log.More {
		head = append(head, fmt.Sprintf("what follows: call with offset %d, or without head and offset for the end", log.To))
	}
	return strings.Join(head, "\n") + "\n--- log ---\n" + text + "\n--- end of this part ---"
}

func explain(ctx context.Context, g *gitlabapi.Client, in args, err error) error {
	no, ok := errors.AsType[*gitlabapi.Error](err)
	if !ok {
		return err
	}
	scope := in.text("scope")
	if no.Status == http.StatusBadRequest && in["project"] == nil && (scope == "blobs" || scope == "commits") {
		return fmt.Errorf("%w. If the instance has no search over all projects, search inside one with project", err)
	}
	path := in.text("project")
	if no.Reason != gitlabapi.NoProject || number.MatchString(path) {
		return err
	}
	name := path[strings.LastIndex(path, "/")+1:]
	query := url.Values{"membership": {"true"}, "simple": {"true"}, "search": {name}, "search_namespaces": {"true"}, "order_by": {"last_activity_at"}, "per_page": {"100"}}
	found, _, failed := gitlabapi.List[gitlabapi.Project](ctx, g, query, "projects")
	if failed != nil {
		return err
	}
	var same []string
	for _, p := range found {
		if at := p.PathWithNamespace; strings.EqualFold(at[strings.LastIndex(at, "/")+1:], name) {
			same = append(same, at)
		}
	}
	switch {
	case len(same) > 0:
		slices.SortStableFunc(same, func(a, b string) int { return ends(b, path) - ends(a, path) })
		more := ""
		if len(same) > maxCandidates {
			same, more = same[:maxCandidates], ", …"
		}
		return fmt.Errorf("%w. Projects named %q this token can reach: %s%s. Use the full path, starting at the top-level group", err, name, strings.Join(same, ", "), more)
	case len(found) >= 100:
		return fmt.Errorf("%w. More than 100 reachable projects match %q; search list_projects with more of the path", err, name)
	}
	return fmt.Errorf("%w. No project named %q is visible to this token; list_projects shows the reachable ones", err, name)
}

const maxCandidates = 5

func ends(path, with string) int {
	if strings.HasSuffix(strings.ToLower(path), "/"+strings.ToLower(with)) {
		return 1
	}
	return 0
}
