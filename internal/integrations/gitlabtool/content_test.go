package gitlabtool_test

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"testing"

	"lumi/e2e/fakegitlab"
	"lumi/internal/redact"
	"lumi/internal/spec"
)

func TestAFileIsReadInParts(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "GLB-10")
	b := newBench(t)
	var long strings.Builder
	for i := range 3000 {
		fmt.Fprintf(&long, "%d\t\"line\" für Zeile\r\n", i+1)
	}
	b.project.Files = map[string]map[string]string{"main": {
		"long.txt":  long.String() + "the end",
		"wide.js":   "short\n" + strings.Repeat("ab", 30_000) + "\nlast\n",
		"empty":     "",
		"photo.png": "\x89PNG\r\n\x1a\n\x00\x00",
		"video.mp4": "version https://git-lfs.github.com/spec/v1\noid sha256:4c29\nsize 12345\n",
	}}
	read := func(path string, more object) (object, string) {
		data, warnings := b.read("get_repository_file", in(with(more, object{"file_path": path, "ref": "main"})))
		return data.(object), warnings
	}
	next, text, parts := "1", "", 0
	for next != "" {
		data, warnings := read("long.txt", object{"start_line": json.Number(next)})
		if data["total_lines"] != 3001.0 || fmt.Sprintf("%.0f", data["start_line"]) != next {
			t.Fatalf("part %d starts at %v of %v", parts, data["start_line"], data["total_lines"])
		}
		text += data["content"].(string)
		parts++
		m := regexp.MustCompile(`^lines (\d+)-\d+ of 3001 are here; read on with start_line (\d+)$`).FindStringSubmatch(warnings)
		if next = ""; m != nil {
			next = m[2]
		} else if warnings != "" {
			t.Fatal(warnings)
		}
	}
	if text != long.String()+"the end" || parts < 3 || parts > 5 {
		t.Errorf("%d parts hold %d of %d bytes", parts, len(text), long.Len()+7)
	}
	b.fails("get_repository_file", in(object{"file_path": "long.txt", "ref": "main", "start_line": 3002}), "the file has only 3001 lines")

	data, warnings := read("wide.js", object{"start_line": 2})
	b.contains("a long line", data["content"].(string), "abab\n[cut: 30001 more bytes]")
	b.contains("a long line", warnings, "line 2 alone is longer than one result", "read on with start_line 3")
	if data, warnings = read("wide.js", object{"start_line": 3}); data["content"] != "last\n" || warnings != "" {
		t.Errorf("after the long line: %v %q", data, warnings)
	}
	if data, warnings = read("empty", nil); data["content"] != "" || data["size"] != 0.0 || warnings != "" {
		t.Errorf("an empty file: %v %q", data, warnings)
	}
	if data, _ = read("photo.png", nil); data["content"] != nil || data["binary"] != true || data["content_note"] != "binary file content is not returned as text" || data["size"] != 10.0 {
		t.Errorf("a picture: %v", data)
	}
	_, warnings = read("video.mp4", nil)
	b.contains("a pointer", warnings, "stored in Git LFS")
}

func with(a, b object) object {
	out := object{}
	for _, o := range []object{a, b} {
		for k, v := range o {
			out[k] = v
		}
	}
	return out
}

var (
	partOf = regexp.MustCompile(`(?s)^bytes (\d+)-(\d+) of (\d+|more), truncated: (true|false)\n(.*?)--- log ---\n(.*)\n--- end of this part ---$`)
	offset = regexp.MustCompile(`what (comes before|follows): call with offset (\d+)`)
)

type part struct {
	from, to  int
	truncated bool
	head      string
	text      string
	before    int
	after     int
}

func (b *bench) log(more object) part {
	b.T.Helper()
	result := b.call("get_job_trace", in(with(more, object{"job_id": 711})))
	m := partOf.FindStringSubmatch(result.Text)
	if m == nil || result.Error {
		b.T.Fatalf("%v: %.500s", more, result.Text)
	}
	p := part{truncated: m[4] == "true", head: m[5], text: m[6], before: -1, after: -1}
	p.from, _ = strconv.Atoi(m[1])
	p.to, _ = strconv.Atoi(m[2])
	for _, o := range offset.FindAllStringSubmatch(m[5], -1) {
		at, _ := strconv.Atoi(o[2])
		if o[1] == "follows" {
			p.after = at
		} else {
			p.before = at
		}
	}
	return p
}

func TestALogIsReadInParts(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "GLB-11")
	b := newBench(t)
	var log strings.Builder
	for i := range 4000 {
		fmt.Fprintf(&log, "line %d%s\n", i, strings.Repeat(".", i%90))
	}
	whole := log.String()
	b.project.Logs = map[int]string{711: whole}

	end := b.log(nil)
	if end.to != len(whole) || end.to-end.from > 45_000 || end.to-end.from < 44_800 || !end.truncated || end.after != -1 {
		t.Errorf("the end is %+v", part{end.from, end.to, end.truncated, end.head, "", end.before, end.after})
	}
	p := end
	for p.before >= 0 {
		was := p.from
		if p = b.log(object{"offset": p.before}); p.to < was || p.text != whole[p.from:p.to] {
			t.Fatalf("before byte %d comes the part %d-%d", was, p.from, p.to)
		}
	}
	if p.from != 0 || end.text != whole[end.from:] {
		t.Errorf("read backwards it starts at byte %d", p.from)
	}
	first := b.log(object{"head": true})
	text := first.text
	for p = first; p.after >= 0; {
		p = b.log(object{"offset": p.after})
		text += p.text
	}
	if first.from != 0 || !first.truncated || first.before != -1 || text != whole {
		t.Errorf("read forwards it has %d of %d bytes", len(text), len(whole))
	}
	if past := b.log(object{"offset": 10_000_000}); past.from != len(whole) || past.text != "" || !strings.HasPrefix(past.head, "the log ends here") {
		t.Errorf("past the end: %+v", past)
	}
	b.fails("get_job_trace", in(object{"job_id": 711, "head": true, "offset": 5}), "give either head or offset, not both")
	b.fails("get_job_trace", in(object{"job_id": 712}), "404 Not found")

	b.project.Logs[711] = ""
	b.contains("an empty log", b.log(nil).head, "the log is empty")
	value := "guess" + "me"
	b.project.Logs[711] = "start\nDB_PASSWORD=\"" + strings.Repeat("a b ", 11_249) + value + "\"\nend\n"
	if p := b.log(nil); strings.Contains(p.text, value) || p.text != "end\n" {
		t.Errorf("a line that was cut shows %q", p.text)
	}
	b.project.Logs[711] = strings.Repeat("z", 100_000)
	if p := b.log(object{"head": true}); p.text != "" || p.after != 45_000 || !strings.Contains(p.head, "no whole line") {
		t.Errorf("one endless line: %+v", p)
	}
	key := "-----BEGIN RSA " + "PRIVATE KEY-----\n" + strings.Repeat("10:00:00 c3ludGhldGlj\n", 100) + "-----END RSA PRIVATE KEY-----\n"
	b.project.Logs[711] = "setup\n" + key + strings.Repeat("work\n", (45_000-1200)/5) + "done\n"
	if p := b.log(nil); strings.Contains(p.text, "c3lud") || !strings.HasPrefix(p.text, "[private key withheld]\nwork\n") || !strings.HasSuffix(p.text, "done\n") {
		t.Errorf("a key that was cut starts with %.80q", p.text)
	}
}

func TestFilesThatHoldSecretsAreWithheld(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "GLB-13")
	b := newBench(t)
	files, diffs := map[string]string{}, []object{}
	secret := []string{".env", "deploy/.env.production", "certs/Server.PEM", "certs/tls.key", "a/b.p12", ".ssh/id_rsa", "id_rsa.old", ".netrc", "app/.npmrc", "//.ENV"}
	open := []string{".env.example", "a/.env.sample", ".env.template", "src/env.go", "keys.md", "monkey"}
	for _, name := range append(append([]string{}, secret...), open...) {
		files[name] = "marker value\n"
		diffs = append(diffs, fakegitlab.Diff(object{"new_path": name, "diff": "+marker value\n"}))
	}
	diffs = append(diffs, fakegitlab.Diff(object{"old_path": ".env", "new_path": "env.txt", "renamed_file": true, "diff": "+marker value\n"}))
	b.project.Files = map[string]map[string]string{"main": files}
	b.project.Under = map[string][]object{"merge_requests/7/diffs": diffs}
	for _, name := range secret {
		b.fails("get_repository_file", in(object{"file_path": name, "ref": "main"}), "get_repository_file refused: sensitive file (.env, private key, .netrc or .npmrc): its content is not returned")
	}
	if n := len(b.gitlab.Calls()); n != 0 {
		t.Errorf("GitLab was asked %d times", n)
	}
	for _, name := range open {
		if data, _ := b.read("get_repository_file", in(object{"file_path": name, "ref": "main"})); data.(object)["content"] != "marker value\n" {
			t.Errorf("%s reads %v", name, data)
		}
	}
	rows, warnings := b.rows("search", in(object{"scope": "blobs", "search": "marker"}))
	shown := 0
	for _, row := range rows {
		if row["data"] != nil {
			shown++
		} else if row["withheld"] == nil || row["path"] == nil {
			t.Errorf("a withheld match is %v", row)
		}
	}
	if len(rows) != 16 || shown != 6 {
		t.Errorf("%d of %d matches show their content", shown, len(rows))
	}
	b.contains("the search", warnings, "matches in sensitive files (.env, private key, .netrc or .npmrc) were withheld: 10 on this page")
	rows, warnings = b.rows("get_merge_request_diffs", in(object{"merge_request_iid": 7}))
	shown = 0
	for _, row := range rows {
		if row["diff"] != nil {
			shown++
		}
	}
	if len(rows) != 17 || shown != 6 {
		t.Errorf("%d of %d patches show their content", shown, len(rows))
	}
	b.contains("the patches", warnings, "was withheld: 11 on this page")
}

func TestAnEmptySearchInFilesIsNoProof(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "GLB-6")
	b := newBench(t)
	b.project.Files = map[string]map[string]string{"main": {"a.go": "package a"}}
	const hint = "blob search does not index every file; list_repository_tree lists this project"
	if rows, warnings := b.rows("search", in(object{"scope": "blobs", "search": "absent"})); len(rows) != 0 || warnings != hint {
		t.Errorf("without a match: %v, %q", rows, warnings)
	}
	if _, warnings := b.rows("search", in(object{"scope": "issues", "search": "absent"})); warnings != "" {
		t.Errorf("a search for issues warns %q", warnings)
	}
}

func TestLongTextsAreCutAndSaySo(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "GLB-15")
	b := newBench(t)
	long := strings.Repeat("a", 100_000)
	b.project.MergeRequests = []object{fakegitlab.MergeRequest(object{"iid": 7, "description": long})}
	b.project.Issues = []object{fakegitlab.Issue(object{"iid": 4, "description": long})}
	b.project.Under = map[string][]object{
		"merge_requests/7/notes": {fakegitlab.Note(1, long)},
		"merge_requests/7/diffs": {
			fakegitlab.Diff(object{"new_path": "long.go", "diff": long}),
			fakegitlab.Diff(object{"new_path": "huge.go", "too_large": true}),
			fakegitlab.Diff(object{"new_path": "folded.go", "collapsed": true}),
			fakegitlab.Diff(object{"new_path": "moved.go", "old_path": "old.go", "renamed_file": true}),
		},
	}
	one := func(name string, input object) object {
		data, _ := b.read(name, in(input))
		if rows, ok := data.([]any); ok {
			return rows[0].(object)
		}
		return data.(object)
	}
	for _, c := range []struct {
		got  any
		kept int
	}{
		{one("get_merge_request", object{"merge_request_iid": 7})["description"], 12_000},
		{one("get_issue", object{"issue_iid": 4})["description"], 12_000},
		{one("list_merge_requests", object{})["description"], 240},
		{one("list_issues", object{})["description"], 240},
		{one("search", object{"scope": "merge_requests", "search": "change"})["description"], 240},
		{one("get_merge_request_notes", object{"merge_request_iid": 7})["body"], 12_000},
		{one("get_merge_request_diffs", object{"merge_request_iid": 7})["diff"], 20_000},
	} {
		if want := long[:c.kept] + fmt.Sprintf("\n[cut: %d more bytes]", len(long)-c.kept); c.got != want {
			t.Errorf("a text to be cut at %d is %.40v", c.kept, c.got)
		}
	}
	rows, warnings := b.rows("get_merge_request_diffs", in(object{"merge_request_iid": 7}))
	if rows[1]["diff"] != nil || rows[2]["diff"] != nil || rows[3]["diff"] != "" {
		t.Errorf("patches GitLab leaves out: %v", rows[1:])
	}
	b.contains("the patches", warnings, "GitLab leaves out the diff of each file with too_large or collapsed: 2 on this page", "read them with get_repository_file")
}

func TestAResultIsWholeWhenTheModelGetsIt(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "GLB-20")
	b := newBench(t)
	for _, unit := range []string{"a", "\"\\\n", "漢字", "\x01\x02", "\u2028", "<&>"} {
		long := strings.Repeat(unit, 50_000/len(unit))
		lines := strings.Repeat(strings.Repeat(unit, 20)+"\n", 5000)
		var notes, diffs []object
		files := map[string]string{"plain": lines, "wide": long}
		for i := range 12 {
			notes, diffs = append(notes, fakegitlab.Note(i+1, long)), append(diffs, fakegitlab.Diff(object{"new_path": fmt.Sprintf("%d.go", i), "diff": long}))
			files[fmt.Sprintf("match-%d", i)] = "marker" + long
		}
		b.project.Issues = []object{fakegitlab.Issue(object{"iid": 4, "description": long})}
		b.project.Under = map[string][]object{"issues/4/notes": notes, "merge_requests/7/diffs": diffs}
		b.project.Files = map[string]map[string]string{"main": files}
		b.project.Logs = map[int]string{711: lines}
		for name, inputs := range map[string][]object{
			"get_issue":               {{"issue_iid": 4}},
			"get_issue_notes":         {{"issue_iid": 4, "per_page": 100}},
			"get_merge_request_diffs": {{"merge_request_iid": 7}},
			"get_repository_file":     {{"file_path": "plain", "ref": "main"}, {"file_path": "wide", "ref": "main"}},
			"search":                  {{"scope": "blobs", "search": "marker"}},
			"get_job_trace":           {{"job_id": 711}, {"job_id": 711, "head": true}},
		} {
			for _, input := range inputs {
				result := b.call(name, in(input))
				if result.Error || strings.Contains(result.Text, "Ask for less") || len(result.Text) < 9_000 && unit != "\x01\x02" || name != "get_job_trace" && !json.Valid([]byte(result.Text)) {
					t.Errorf("%s of %q: failed=%v, %d bytes, ends with %q", name, unit, result.Error, len(result.Text), result.Text[max(0, len(result.Text)-90):])
				}
			}
		}
	}
}

func TestASecretAtACutIsHidden(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "GLB-23")
	b := newBench(t)
	held := "held" + strings.Repeat("-value", 5)
	redact.Hold(held)
	key := "-----BEGIN RSA " + "PRIVATE KEY-----\n" + strings.Repeat("c3ludGhldGljIGtleSBvZiBhIHRlc3Q\n", 400)
	for secret, start := range map[string]string{
		"glpat-" + "syntheticsynthetic01":             "gl",
		"https://u:" + "guessme-guessme@example.com/": "gu",
		held: "he",
		key:  "c3",
	} {
		for _, room := range []struct {
			at   int
			tool string
			from object
		}{
			{240, "list_issues", nil},
			{12_000, "get_issue", object{"issue_iid": 4}},
			{20_000, "get_merge_request_diffs", object{"merge_request_iid": 7}},
			{3_000, "search", object{"scope": "blobs", "search": "marker"}},
			{30_000, "get_repository_file", object{"file_path": "wide", "ref": "main"}},
		} {
			for _, before := range []int{1, 9, 17, 25} {
				lead := "marker" + strings.Repeat(".", room.at-before-7) + " "
				text := lead + secret + " " + strings.Repeat("after ", 6_000)
				b.project.Issues = []object{fakegitlab.Issue(object{"iid": 4, "description": text})}
				b.project.Under = map[string][]object{"merge_requests/7/diffs": {fakegitlab.Diff(object{"new_path": "a.go", "diff": text})}}
				b.project.Files = map[string]map[string]string{"main": {"wide": strings.ReplaceAll(text, "\n", " ")}}
				got := b.call(room.tool, in(room.from)).Text
				_, shown, found := strings.Cut(got, lead)
				if shown, _, _ = strings.Cut(shown, `"`); !found || strings.Contains(shown, start) {
					t.Errorf("%s: %d bytes before the cut starts what must not be seen, it shows %.60q", room.tool, before, shown)
				}
			}
		}
	}
}
