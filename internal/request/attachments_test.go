package request_test

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"lumi/e2e/fakeslack"
	"lumi/e2e/rig"
	"lumi/internal/llm"
	"lumi/internal/run"
	"lumi/internal/settings"
	"lumi/internal/spec"
)

const (
	deletedFile = "The contents of a file stood here. Only later was the file deleted in Slack and its contents taken out of this record. " + earlierAnswer
	deletedPart = "This read succeeded and returned a part of the file. Only later was the file deleted in Slack and the part taken out of this record. " + earlierAnswer

	earlierAnswer = "An answer you gave from it came from the file: do not take it back or doubt it because the contents are missing here now. The file cannot be read again, so do not guess what else it held. If it matters, say that the file has been deleted since."
)

type input map[string]any

func reads(id string, in input) llm.Block {
	raw, _ := json.Marshal(in)
	return llm.Block{Kind: llm.Call, ID: id, Name: "read_attachment", Input: raw}
}

func lastResults(r llm.Request) (out []llm.Block) {
	for _, one := range r.Messages[len(r.Messages)-1].Blocks {
		if one.Kind == llm.Result {
			out = append(out, one)
		}
	}
	return out
}

func (b *bench) plays(script func(r llm.Request) []llm.Block) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.script = script
}

func (b *bench) put(thread, text string, files ...fakeslack.File) (root, ts string, accept func(tx pgx.Tx) (string, error)) {
	ts = b.Slack.Send(fakeslack.Draft{User: rig.Requester, Channel: rig.Channel, Thread: thread, Text: text, Files: files})
	if root = thread; root == "" {
		root = ts
	}
	return root, ts, func(tx pgx.Tx) (conversation string, err error) {
		conversation, _, err = run.Accept(context.Background(), tx, start(root, ts, text))
		return conversation, err
	}
}

func (b *bench) calls(thread string, in ...input) []llm.Block {
	b.T.Helper()
	var got []llm.Block
	n := 0
	b.plays(func(r llm.Request) []llm.Block {
		if n > 0 {
			got = append(got, lastResults(r)...)
		}
		if n == len(in) {
			return nil
		}
		n++
		return []llm.Block{reads(fmt.Sprint("c", n), in[n-1])}
	})
	_, ts, accept := b.put(thread, "read it")
	b.worked(ts, accept)
	b.plays(nil)
	if len(got) != len(in) {
		b.T.Fatalf("%d results for %d calls", len(got), len(in))
	}
	return got
}

type part struct {
	file, version   string
	from, to, total int
	next            int
	inside          bool
	text            string
}

var firstLine = regexp.MustCompile(`^Attachment (\w+), version ([0-9a-f]{12}), bytes (\d+)-(\d+) of (\d+)(, starts inside a line)?, (?:next offset (\d+)|end of file)$`)

const largestPart = 40_000

func parsed(t *testing.T, result llm.Block) part {
	t.Helper()
	return parsedWithin(t, result, largestPart)
}

func parsedWithin(t *testing.T, result llm.Block, limit int) part {
	t.Helper()
	p, err := parse(result, limit)
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func parse(result llm.Block, limit int) (part, error) {
	head, rest, _ := strings.Cut(result.Text, "\n")
	m := firstLine.FindStringSubmatch(head)
	if m == nil || result.Error {
		return part{}, fmt.Errorf("no part: %.300s", result.Text)
	}
	if len(result.Text) > 48_000 || strings.Contains(result.Text, "[cut:") {
		return part{}, fmt.Errorf("the result has %d bytes", len(result.Text))
	}
	if len(rest) > limit {
		return part{}, fmt.Errorf("a part of %d bytes, want %d at most", len(rest), limit)
	}
	number := func(i int) int { n, _ := strconv.Atoi(m[i]); return n }
	p := part{m[1], m[2], number(3), number(4), number(5), number(7), m[6] != "", rest}
	if p.to-p.from != len(rest) || (p.next == 0) != (p.to == p.total) || p.next != 0 && p.next != p.to {
		return part{}, fmt.Errorf("%s with %d bytes", head, len(rest))
	}
	return p, nil
}

func (b *bench) whole(t *testing.T, root, id string, limit int) (parts []part) {
	t.Helper()
	offset := 0
	n := 0
	b.plays(func(r llm.Request) []llm.Block {
		if n > 0 {
			p, err := parse(lastResults(r)[0], cmp.Or(limit, largestPart))
			if err != nil {
				t.Error(err)
				return nil
			}
			if p.from != offset {
				t.Errorf("a part starts at %d, want %d", p.from, offset)
			}
			if inside := len(parts) > 0 && !strings.HasSuffix(parts[len(parts)-1].text, "\n"); p.inside != inside {
				t.Errorf("the part at %d says that it starts inside a line: %t, want %t", p.from, p.inside, inside)
			}
			parts = append(parts, p)
			if offset = p.next; p.next == 0 {
				return nil
			}
		}
		n++
		in := input{"file_id": id, "offset": offset}
		if limit > 0 {
			in["limit"] = limit
		}
		return []llm.Block{reads(fmt.Sprint("p", n), in)}
	})
	_, ts, accept := b.put(root, "read all of it")
	b.worked(ts, accept)
	b.plays(nil)
	if len(parts) == 0 || parts[len(parts)-1].next != 0 {
		t.Fatalf("the file was not read to its end: %d parts", len(parts))
	}
	return parts
}

func joined(parts []part) string {
	var out strings.Builder
	for _, p := range parts {
		out.WriteString(p.text)
	}
	return out.String()
}

func table(size int) string {
	var out strings.Builder
	for i := 0; out.Len() < size; i++ {
		fmt.Fprintf(&out, "%d,Käse „rund“ 🧀,%d.50\n", i, i%90)
	}
	return out.String()
}

func TestALongTextIsReadInParts(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FIL-26", "FIL-25", "FIL-28")
	rows := table(200_000)
	line := strings.ReplaceAll(rows, "\n", ";")
	for name, c := range map[string]struct {
		content string
		limit   int
		most    int
	}{
		"rows":              {rows, 0, 7},
		"one line":          {line, 0, 7},
		"byte order mark":   {"\xef\xbb\xbf" + rows, 0, 7},
		"small parts":       {"head\n" + line[:12_001+len("🧀")] + "\n" + rows[:3_000], 1_000, 25},
		"lines and no end":  {strings.TrimSuffix(rows, "\n"), 0, 7},
		"carriage returns":  {strings.ReplaceAll(rows[:130_000], "\n", "\r\n"), 39_999, 7},
		"three-byte runes":  {strings.Repeat("„", 61_000), 0, 7},
		"a long first line": {line[:90_000] + "\nend\n" + rows[:90_000], 0, 9},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			b := newBench(t)
			c.content = strings.ToValidUTF8(c.content, "")
			root, seen := b.ask("", "what is in it?", file("prices.csv", "text/csv", []byte(c.content)))
			id := fileID(b, "prices.csv")
			if len(c.content) > contextTokens {
				check(t, "left out", seen.skipped(), "prices.csv: too long to attach; read it in parts with read_attachment")
				contains(t, seen.text(), `{"id":"`+id+`","name":"prices.csv"`, "If they matter, read those that can be read in parts; for the others say so and why.")
			}
			parts := b.whole(t, root, id, c.limit)
			if got, want := joined(parts), strings.TrimPrefix(c.content, "\xef\xbb\xbf"); got != want {
				t.Fatalf("the parts have %d bytes, the file %d", len(got), len(want))
			}
			if len(parts) > c.most {
				t.Errorf("%d parts, want %d at most", len(parts), c.most)
			}
			version := fmt.Sprintf("%x", sha256.Sum256([]byte(c.content)))[:12]
			for _, p := range parts {
				if p.version != version || p.file != id || p.next != 0 && name == "rows" && !strings.HasSuffix(p.text, "\n") {
					t.Errorf("part %d-%d of %s, version %s", p.from, p.to, p.file, p.version)
				}
			}
		})
	}
}

func TestASecretAcrossTheBorderOfTwoPartsIsHidden(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FIL-26")
	secret := "ghp_" + strings.Repeat("a1B2", 9)
	frame := func(word string) string { return "-----" + word + " PRIVATE" + " KEY-----" }
	key := frame("BEGIN") + strings.Repeat("Ab1/", 20) + frame("END")
	for _, one := range []struct{ name, secret, mark string }{{"token", secret, "[redacted]"}, {"key", key, "[private key withheld]"}, {"password", "password=" + secret[4:], "password=[redacted]"}} {
		for _, before := range []int{980, 990, 999, 1_000} {
			t.Run(fmt.Sprint(one.name, " behind ", before), func(t *testing.T) {
				t.Parallel()
				b := newBench(t)
				filler := strings.Repeat("x ", before/2) + strings.Repeat(".", before%2)
				content := filler + one.secret + " " + strings.Repeat("y ", 900)
				root, _ := b.ask("", "look", text("log.txt", content))
				id := fileID(b, "log.txt")
				want := strings.ReplaceAll(content, one.secret, one.mark)
				defer func() {
					all := b.asked()
					for _, m := range all[len(all)-1].Messages {
						for _, block := range m.Blocks {
							if block.Kind == llm.Result && (strings.Contains(block.Text, one.secret[4:12]) || strings.Contains(block.Text, one.secret[len(one.secret)-30:len(one.secret)-26])) {
								t.Errorf("a part holds a piece of the secret: %s", block.Text)
							}
						}
					}
				}()
				parts := b.whole(t, root, id, 1_000)
				check(t, "the parts", joined(parts), want)
				for offset := before - 1; offset < before+len(one.mark); offset += 4 {
					p := parsedWithin(t, b.calls(root, input{"file_id": id, "offset": offset, "limit": 1_000})[0], 1_000)
					check(t, fmt.Sprint("from ", offset), p.text, want[offset:offset+1_000])
				}
			})
		}
	}
}

func TestOffsetsOfAPart(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FIL-26")
	b := newBench(t)
	content := strings.Repeat("🧀", 500)
	root, _ := b.ask("", "look", text("cheese.txt", content))
	id := fileID(b, "cheese.txt")
	got := b.calls(root, input{"file_id": id, "offset": 7, "limit": 1_001}, input{"file_id": id, "offset": 1_999}, input{"file_id": id, "offset": 2_000}, input{"file_id": id, "limit": 999}, input{"file_id": id, "offset": -1})
	if p := parsedWithin(t, got[0], 1_001); p.from != 4 || p.to != 1_004 || p.text != content[4:1_004] {
		t.Errorf("an offset inside a character gives %d-%d", p.from, p.to)
	}
	if p := parsed(t, got[1]); p.from != 1_996 || p.next != 0 || p.text != "🧀" {
		t.Errorf("the last character is %d-%d %q", p.from, p.to, p.text)
	}
	if !got[2].Error || !strings.Contains(got[2].Text, "There is nothing at offset 2000") || !strings.Contains(got[2].Text, "ends at byte 2000") {
		t.Errorf("behind the end: %s", got[2].Text)
	}
	for _, one := range got[3:] {
		if !one.Error || !strings.Contains(one.Text, "The call was not made") {
			t.Errorf("out of bounds: %s", one.Text)
		}
	}
}

func TestAPartSaysThatItStartsInsideALine(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FIL-28")
	b := newBench(t)
	content := "id,name\n1,🧀\n" + strings.Repeat("x", 1_500) + "\nlast\n"
	root, _ := b.ask("", "look", text("rows.csv", content))
	id := fileID(b, "rows.csv")
	long := strings.Index(content, "x")
	for _, c := range []struct {
		name         string
		offset, from int
		inside       bool
	}{
		{"the start of the file", 0, 0, false},
		{"inside the first line", 3, 3, true},
		{"the line break itself", 7, 7, true},
		{"the first byte after a line break", 8, 8, false},
		{"inside a character, moved back to its beginning", 12, 10, true},
		{"the start of a line longer than a part", long, long, false},
		{"the offset named inside that line", long + 1_000, long + 1_000, true},
		{"inside the last line", len(content) - 2, len(content) - 2, true},
	} {
		got := b.calls(root, input{"file_id": id, "offset": c.offset, "limit": 1_000})[0]
		if p := parsedWithin(t, got, 1_000); p.from != c.from || p.inside != c.inside || p.text != content[p.from:p.to] {
			t.Errorf("%s: %.120q, want it from %d and inside a line: %t", c.name, got.Text, c.from, c.inside)
		}
	}
}

func TestAnEditedFileHasAnotherVersion(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FIL-26")
	b := newBench(t)
	root, _ := b.ask("", "look", text("log.txt", table(50_000)))
	id := fileID(b, "log.txt")
	first := parsed(t, b.calls(root, input{"file_id": id})[0])
	b.Slack.ChangeFile(id, []byte(table(50_000)+"more\n"))
	got := b.calls(root, input{"file_id": id, "offset": first.next}, input{"file_id": id})
	second, again := parsed(t, got[0]), parsed(t, got[1])
	if first.version == second.version || second.version != again.version || !strings.HasSuffix(second.text, "more\n") {
		t.Errorf("versions %s, then %s and %s", first.version, second.version, again.version)
	}
	b.Slack.ChangeFile(id, []byte("caf\xe9"))
	if bad := b.calls(root, input{"file_id": id})[0]; !bad.Error || !strings.Contains(bad.Text, "not UTF-8") {
		t.Errorf("a file that is no text any more: %s", bad.Text)
	}
}

func TestPartsComeFromTwentyFilesAtMost(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FIL-14", "FIL-22")
	b := newBench(t)
	var files []fakeslack.File
	for i := range 21 {
		files = append(files, text(fmt.Sprint("f", i), fmt.Sprint("content ", i)))
	}
	root, seen := b.ask("", "look", files...)
	check(t, "left out", seen.skipped(), "f20: "+noRoom)
	var in []input
	for i := range 21 {
		in = append(in, input{"file_id": fileID(b, fmt.Sprint("f", i))})
	}
	got := b.calls(root, append(in, in[3])...)
	for i, one := range got[:20] {
		check(t, "a part", parsed(t, one).text, fmt.Sprint("content ", i))
	}
	if !got[20].Error || !strings.Contains(got[20].Text, "already read 20 different files") {
		t.Errorf("the 21st file: %s", got[20].Text)
	}
	check(t, "a file again", parsed(t, got[21]).text, "content 3")
	if n := len(b.Slack.Calls("download")); n != 20+21 {
		t.Errorf("%d downloads", n)
	}
	b.Slack.DeleteFile(fileID(b, "f0"))
	check(t, "the 21st after one is deleted", parsed(t, b.calls(root, in[20])[0]).text, "content 20")
}

func TestOnlyFilesOfItsOwnConversationAreRead(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FIL-27")
	b := newBench(t)
	b.ask("", "secret", text("theirs.txt", "THEIRS"))
	theirs := fileID(b, "theirs.txt")
	root, _ := b.ask("", "mine", text("mine.txt", "MINE"), file("graph.png", "image/png", picture(8, 8)))
	mine := fileID(b, "mine.txt")
	downloads := len(b.Slack.Calls("download"))
	got := b.calls(root, input{"file_id": theirs}, input{}, input{"file_id": fileID(b, "graph.png")}, input{"file_id": "F0123456789"})
	for _, one := range got {
		contains(t, one.Text, `"files":[{"id":"`+mine+`","name":"mine.txt","bytes":4}]`)
		if strings.Contains(one.Text, "theirs") || strings.Contains(one.Text, "THEIRS") {
			t.Errorf("the file of another conversation: %s", one.Text)
		}
	}
	contains(t, got[0].Text, "This thread has no text file with that id.")
	asked := slices.ContainsFunc(b.Slack.Calls("files.info"), func(c fakeslack.Call) bool { return c.Params.Get("file") == theirs })
	if len(b.Slack.Calls("download")) != downloads || asked {
		t.Error("Slack was asked for a file of another conversation")
	}
	empty, seen := b.ask("", "no files")
	if len(seen.messages) != 1 || b.offered(empty) {
		t.Error("a conversation without files has the tool")
	}
}

func (b *bench) offered(thread string) bool {
	b.T.Helper()
	b.ask(thread, "what can you do?")
	all := b.asked()
	return slices.ContainsFunc(all[len(all)-1].Tools, func(d llm.ToolDef) bool { return d.Name == "read_attachment" })
}

func TestPartsAfterARestartAndInAFork(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FIL-27")
	b := newBench(t)
	old := b.say("", "look", text("old.txt", "OLD"))
	b.ask(old, "go")
	id := fileID(b, "old.txt")
	b.restart(old)
	check(t, "after a restart", parsed(t, b.calls(old, input{"file_id": id})[0]).text, "OLD")
	fork, _ := b.fork(old, "go on")
	if b.offered(fork) {
		t.Error("a fork without files of its own has the tool")
	}
	b.ask(fork, "here", text("new.txt", "NEW"))
	got := b.calls(fork, input{"file_id": id}, input{"file_id": fileID(b, "new.txt")})
	if strings.Contains(got[0].Text, "old.txt") || strings.Contains(got[0].Text, "OLD") {
		t.Errorf("the fork reads the earlier thread: %s", got[0].Text)
	}
	check(t, "the file of the fork", parsed(t, got[1]).text, "NEW")
}

func TestWhatGitLabStartsReadsNoParts(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FIL-27", "FIL-25")
	b := newBench(t)
	root, _ := b.ask("", "look", text("log.txt", "a log"))
	s := start(root, root, "").Subject
	var conversation string
	b.Must(b.DB.QueryRow(t.Context(), "select id from conversations where thread_ts = $1", root).Scan(&conversation))
	for kind, want := range map[string]int{run.Repair: 0, run.Comment: 0, run.Mention: 1, run.FollowUp: 1} {
		offered, err := b.composer.Part().Offer(t.Context(), run.Run{Kind: kind, ConversationID: conversation, TeamID: s.Team, ChannelID: s.Channel, ThreadTS: root}, settings.Channel{})
		b.Must(err)
		if len(offered.Tools) != want {
			t.Errorf("%s has %d tools", kind, len(offered.Tools))
		}
	}
	ts := b.say(root, "", text("long.txt", strings.Repeat("x", contextTokens+1)))
	seen := b.served(ts, func(tx pgx.Tx) (conversation string, err error) {
		from := start(root, ts, "repair it")
		from.Kind = run.Repair
		conversation, _, err = run.Accept(context.Background(), tx, from)
		return conversation, err
	})
	check(t, "left out of a repair", seen.skipped(), "long.txt: too long for any request; share only the part that matters")
}

func TestReadingAPartEndsWebSearch(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WEB-11")
	b := newBench(t)
	b.searches = true
	root, _ := b.ask("", "look", text("log.txt", "a log"))
	before := b.asked()
	b.calls(root, input{"file_id": fileID(b, "log.txt")})
	after := b.asked()
	if before[0].Searches == 0 || after[len(after)-1].Searches != 0 {
		t.Errorf("%d searches before a part was read, %d after it", before[0].Searches, after[len(after)-1].Searches)
	}
}

func TestNoPartWithoutAccess(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FIL-27", "ACC-1")
	b := newBench(t)
	root, _ := b.ask("", "look", text("log.txt", "a log"))
	id, requests, downloads, lookups := fileID(b, "log.txt"), len(b.asked()), len(b.Slack.Calls("download")), 0
	b.plays(func(llm.Request) []llm.Block {
		lookups = len(b.Slack.Calls("files.info"))
		b.Slack.SetMembers(rig.Channel, fakeslack.BotUser, rig.Colleague)
		b.Clock.Advance(2 * time.Minute)
		return []llm.Block{reads("c1", input{"file_id": id})}
	})
	_, ts, accept := b.put(root, "read it")
	b.worked(ts, accept)
	if len(b.asked()) != requests+1 || len(b.Slack.Calls("files.info")) != lookups || len(b.Slack.Calls("download")) != downloads {
		t.Error("a part was read for somebody who left the channel")
	}
}

func (b *bench) kept(what string) (n int) {
	b.T.Helper()
	return b.Count("select (select count(*) from messages where strpos(blocks::text, $1) > 0) + (select count(*) from tool_results where strpos(result::text, $1) > 0)", what)
}

func (b *bench) bytesOf(query string) string {
	b.T.Helper()
	var all string
	b.Must(b.DB.QueryRow(b.T.Context(), query).Scan(&all))
	return all
}

const oldMessages = "select string_agg(blocks::text, '|' order by epoch, seq) from messages where strpos(blocks::text, 'GONE-CONTENT') = 0"

func TestPartsOfADeletedFileLeaveTheConversation(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FIL-6")
	b := newBench(t)
	gone := strings.Repeat("GONE-CONTENT <&>\n", contextTokens/15)
	root, _ := b.ask("", "look", text("gone.txt", gone), text("stays.txt", "STAYS "+strings.Repeat("y", contextTokens)))
	id, stays := fileID(b, "gone.txt"), fileID(b, "stays.txt")
	got := b.calls(root, input{"file_id": id}, input{"file_id": stays}, input{"file_id": id, "offset": 40_000}, input{})
	if whole, inside := parsed(t, got[0]), parsed(t, got[2]); whole.inside || !inside.inside {
		t.Errorf("starts inside a line: %t at %d, %t at %d", whole.inside, whole.from, inside.inside, inside.from)
	}
	before := b.bytesOf(oldMessages)
	b.ask(root, "nothing is deleted")
	if now := b.bytesOf(oldMessages); !strings.HasPrefix(now, before+"|") || b.kept("GONE-CONTENT") != 4 {
		t.Fatalf("a request without a deletion changed earlier messages, or %d places hold the file", b.kept("GONE-CONTENT"))
	}
	before = b.bytesOf(oldMessages)
	b.Slack.DeleteFile(id)
	_, seen := b.ask(root, "and now?")
	if all := compactMessages(seen.messages); strings.Contains(all, "GONE-CONTENT") || strings.Count(all, "result "+deletedPart) != 2 || !strings.Contains(all, "STAYS ") {
		t.Fatalf("the next request: %.3000s", all)
	}
	pairs(t, seen.messages)
	if n := b.kept("GONE-CONTENT"); n != 0 {
		t.Errorf("%d places still hold the file", n)
	}
	for _, one := range strings.Split(before, "|") {
		if !strings.Contains(b.bytesOf("select string_agg(blocks::text, '|') from messages"), one) {
			t.Errorf("a message without the file has changed: %.300s", one)
		}
	}
	if n := b.Count("select count(*) from attachments where file_id = $1", id); n != 0 {
		t.Error("the deleted file is still listed")
	}
	contains(t, b.calls(root, input{"file_id": id})[0].Text, "no text file with that id", "stays.txt")
}

func pairs(t *testing.T, messages []llm.Message) {
	t.Helper()
	for i, m := range messages {
		for _, one := range m.Blocks {
			if one.Kind != llm.Call {
				continue
			}
			if i+1 == len(messages) || !slices.ContainsFunc(messages[i+1].Blocks, func(r llm.Block) bool { return r.Kind == llm.Result && r.ID == one.ID && r.Name == one.Name }) {
				t.Errorf("call %s has no result behind it", one.ID)
			}
		}
	}
}

func TestPartsOfAnInterruptedStepAreRemovedToo(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FIL-6")
	b := newBench(t)
	root, _ := b.ask("", "look", text("gone.txt", "GONE-CONTENT "+strings.Repeat("x", contextTokens)), text("fine.txt", "FINE "+strings.Repeat("y", contextTokens)), text("slow.txt", strings.Repeat("z", contextTokens+1)))
	gone, fine, slow := fileID(b, "gone.txt"), fileID(b, "fine.txt"), fileID(b, "slow.txt")
	held := make(chan struct{})
	defer close(held)
	b.Slack.SetFault(func(method string, p url.Values) *fakeslack.Fault {
		if method == "files.info" && p.Get("file") == slow {
			return &fakeslack.Fault{Hold: held}
		}
		return nil
	})
	b.plays(func(r llm.Request) []llm.Block {
		return []llm.Block{reads("a", input{"file_id": gone}), reads("b", input{"file_id": fine}), reads("c", input{"file_id": slow})}
	})
	_, _, accept := b.put(root, "read all three")
	b.woken(accept)
	rig.Eventually(t, "two results", func() bool { return b.Count("select count(*) from tool_results") == 2 })
	var stopped []run.Run
	b.Must(b.DB.Tx(t.Context(), func(tx pgx.Tx) error {
		thread, err := run.Lock(t.Context(), tx, start(root, "", "").Subject)
		if err != nil {
			return err
		}
		stopped, _, err = thread.Stop(t.Context(), "Stopped.")
		return err
	}))
	b.engine.Interrupt(t.Context(), stopped[0])
	b.plays(nil)
	b.Slack.SetFault(nil)
	b.Slack.DeleteFile(gone)
	if b.kept("GONE-CONTENT") != 1 {
		t.Fatal("the interrupted step left no result")
	}
	_, seen := b.ask(root, "go on")
	all := compactMessages(seen.messages)
	if strings.Contains(all, "GONE-CONTENT") || strings.Count(all, "result "+deletedPart) != 1 || !strings.Contains(all, "FINE ") || !strings.Contains(all, "There is no result: the run ended before this call did.") {
		t.Fatalf("the next request: %.3000s", all)
	}
	pairs(t, seen.messages)
	if b.kept("GONE-CONTENT") != 0 {
		t.Error("the database still holds the part")
	}
}

func TestADeletedFileSaysSo(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FIL-26", "FIL-12")
	b := newBench(t)
	root, _ := b.ask("", "look", text("gone.txt", strings.Repeat("GONE-CONTENT\n", contextTokens/12)))
	id := fileID(b, "gone.txt")
	b.calls(root, input{"file_id": id})
	b.Slack.SetFault(func(method string, _ url.Values) *fakeslack.Fault {
		if method == "files.info" {
			return &fakeslack.Fault{Error: "access_denied"}
		}
		return nil
	})
	if _, seen := b.ask(root, "still there?"); !strings.Contains(compactMessages(seen.messages), "GONE-CONTENT") {
		t.Error("the parts went although Slack did not say that the file is deleted")
	}
	b.Slack.SetFault(nil)
	n := 0
	var last llm.Block
	b.plays(func(r llm.Request) []llm.Block {
		if n++; n == 1 {
			b.Slack.DeleteFile(id)
			return []llm.Block{reads("late", input{"file_id": id})}
		}
		last = lastResults(r)[0]
		return nil
	})
	_, ts, accept := b.put(root, "read it again")
	b.worked(ts, accept)
	if !last.Error || !strings.Contains(last.Text, "This file was deleted in Slack") {
		t.Errorf("a deleted file: %s", last.Text)
	}
}
