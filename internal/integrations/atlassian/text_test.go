package atlassian

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"lumi/internal/spec"
)

func fromJira(t *testing.T, content string) string {
	t.Helper()
	var doc node
	if err := json.Unmarshal([]byte(`{"type":"doc","version":1,"content":[`+content+`]}`), &doc); err != nil {
		t.Fatal(err)
	}
	return documentText(&doc)
}

const issueDocument = `
	{"type":"heading","attrs":{"level":2},"content":[{"type":"text","text":"Steps"}]},
	{"type":"orderedList","attrs":{"order":3},"content":[
		{"type":"listItem","content":[{"type":"paragraph","content":[{"type":"text","text":"Open the "},{"type":"text","text":"shop","marks":[{"type":"strong"},{"type":"link","attrs":{"href":"https://shop.example.com"}}]}]},
			{"type":"bulletList","content":[{"type":"listItem","content":[{"type":"paragraph","content":[{"type":"text","text":"log in"}]}]},{"type":"listItem","content":[{"type":"paragraph","content":[{"type":"text","text":"wait","marks":[{"type":"strike"}]}]}]}]}]},
		{"type":"listItem","content":[{"type":"paragraph","content":[{"type":"text","text":"Run "},{"type":"text","text":"make","marks":[{"type":"code"}]}]}]}]},
	{"type":"codeBlock","attrs":{"language":"sh"},"content":[{"type":"text","text":"if a < b; then\n  echo \"&amp;\"\nfi"}]},
	{"type":"taskList","attrs":{"localId":"a"},"content":[
		{"type":"taskItem","attrs":{"state":"DONE"},"content":[{"type":"text","text":"Tell "},{"type":"mention","attrs":{"id":"1","text":"@A Colleague"}}]},
		{"type":"taskItem","attrs":{"state":"TODO"},"content":[{"type":"text","text":"Fix by "},{"type":"date","attrs":{"timestamp":"1798761600000"}}]},
		{"type":"taskList","content":[{"type":"taskItem","attrs":{"state":"TODO"},"content":[{"type":"text","text":"Test"}]}]}]},
	{"type":"table","content":[
		{"type":"tableRow","content":[{"type":"tableHeader","content":[{"type":"paragraph","content":[{"type":"text","text":"Shop"}]}]},{"type":"tableHeader","content":[{"type":"paragraph","content":[{"type":"text","text":"State"}]}]}]},
		{"type":"tableRow","content":[{"type":"tableCell","content":[{"type":"paragraph","content":[{"type":"text","text":"One"}]},{"type":"paragraph","content":[{"type":"text","text":"Two"}]}]},{"type":"tableCell","content":[{"type":"paragraph","content":[{"type":"status","attrs":{"text":"BLOCKED"}},{"type":"text","text":" "},{"type":"emoji","attrs":{"shortName":":fire:","text":"🔥"}}]}]}]}]},
	{"type":"panel","attrs":{"panelType":"warning"},"content":[{"type":"paragraph","content":[{"type":"text","text":"See "},{"type":"inlineCard","attrs":{"url":"https://example.com/1"}},{"type":"hardBreak"},{"type":"text","text":"and"}]}]},
	{"type":"blockquote","content":[{"type":"paragraph","content":[{"type":"text","text":"It broke"}]},{"type":"paragraph","content":[{"type":"text","text":"again"}]}]},
	{"type":"expand","attrs":{"title":"Log"},"content":[{"type":"paragraph","content":[{"type":"text","text":"none"}]}]},
	{"type":"rule"},
	{"type":"blockCard","attrs":{"url":"https://example.com/2"}}`

const issueText = `## Steps
3. Open the [shop](https://shop.example.com)
   - log in
   - ~~wait~~
4. Run ` + "`make`\n```sh" + `
if a < b; then
  echo "&amp;"
fi
` + "```" + `
- [x] Tell @A Colleague
- [ ] Fix by 2027-01-01
  - [ ] Test
| Shop | State |
| One Two | BLOCKED 🔥 |
See https://example.com/1
and
> It broke
> again
Log
none
---
https://example.com/2`

const wikiPage = `<h2>Steps</h2>
<ol start="3"><li><p>Open the <a href="https://shop.example.com"><strong>shop</strong></a></p><ul><li>log in</li><li><s>wait</s></li></ul></li>
<li>Run <code>make</code></li></ol>
<ac:structured-macro ac:name="code" ac:schema-version="1"><ac:parameter ac:name="language">sh</ac:parameter><ac:plain-text-body><![CDATA[if a < b; then
  echo "&amp;"
fi]]></ac:plain-text-body></ac:structured-macro>
<ac:task-list>
<ac:task><ac:task-id>1</ac:task-id><ac:task-status>complete</ac:task-status><ac:task-body>Tell <ac:link><ri:user ri:account-id="5b10" /></ac:link></ac:task-body></ac:task>
<ac:task><ac:task-id>2</ac:task-id><ac:task-status>incomplete</ac:task-status><ac:task-body>Fix by <time datetime="2027-01-01" /></ac:task-body></ac:task>
</ac:task-list>
<table data-layout="default"><colgroup><col /><col /></colgroup><tbody>
<tr><th><p>Shop</p></th><th><p>State</p></th></tr>
<tr><td><p>One</p><p>Two</p></td><td><p><ac:structured-macro ac:name="status"><ac:parameter ac:name="title">BLOCKED</ac:parameter><ac:parameter ac:name="colour">Red</ac:parameter></ac:structured-macro> <ac:emoticon ac:name="fire" ac:emoji-shortname=":fire:" ac:emoji-fallback="🔥" /></p></td></tr>
</tbody></table>
<ac:layout><ac:layout-section ac:type="single"><ac:layout-cell>
<ac:structured-macro ac:name="warning"><ac:rich-text-body><p>See <ac:link><ri:page ri:content-title="Runbook" /></ac:link><br />and <ac:link><ri:page ri:space-key="OPS" ri:content-title="On call" /><ac:link-body>this <em>page</em></ac:link-body></ac:link></p></ac:rich-text-body></ac:structured-macro>
</ac:layout-cell></ac:layout-section></ac:layout>
<blockquote><p>It broke</p><p>again</p></blockquote>
<ac:structured-macro ac:name="expand"><ac:parameter ac:name="title">Log</ac:parameter><ac:rich-text-body><p>none &uuml;ber&nbsp;all</p></ac:rich-text-body></ac:structured-macro>
<hr />
<pre>  kept
    as is</pre>`

const wikiText = `## Steps
3. Open the [shop](https://shop.example.com)
   - log in
   - ~~wait~~
4. Run ` + "`make`\n```sh" + `
if a < b; then
  echo "&amp;"
fi
` + "```" + `
- [x] Tell @5b10
- [ ] Fix by 2027-01-01
| Shop | State |
| One Two | BLOCKED 🔥 |
See Runbook
and [this page](On call)
> It broke
> again
Log
none über all
---
` + "```\n  kept\n    as is\n```"

func TestDocumentsKeepTheirForm(t *testing.T) {
	spec.Covers(t, "ATL-12")
	if got := fromJira(t, issueDocument); got != issueText {
		t.Errorf("a Jira document reads\n%s", got)
	}
	if got := pageText(wikiPage); got != wikiText {
		t.Errorf("a wiki page reads\n%s", got)
	}
	if got := documentText(nil); got != "" {
		t.Errorf("no document reads %q", got)
	}
}

func TestWhatIsNoTextIsNamed(t *testing.T) {
	spec.Covers(t, "ATL-13")
	got := fromJira(t, `
		{"type":"mediaSingle","content":[{"type":"media","attrs":{"type":"file","id":"1","collection":"","alt":"error.png"}},{"type":"caption","content":[{"type":"text","text":"The error"}]}]},
		{"type":"mediaGroup","content":[{"type":"media","attrs":{"type":"file","id":"2"}}]},
		{"type":"extension","attrs":{"extensionType":"com.example","extensionKey":"chart"}}`)
	if want := "[attachment: error.png]\nThe error\n[attachment]\n[macro: chart]"; got != want {
		t.Errorf("a Jira document reads %q", got)
	}
	got = pageText(`<p><ac:image ac:width="100"><ri:attachment ri:filename="plan.png" /></ac:image> <ac:image><ri:url ri:value="https://example.com/a.png" /></ac:image></p>
		<ac:structured-macro ac:name="toc" /><ac:structured-macro ac:name="jira"><ac:parameter ac:name="server">Jira</ac:parameter><ac:parameter ac:name="key">ABC-1</ac:parameter></ac:structured-macro>
		<ac:structured-macro ac:name="view-file"><ac:parameter ac:name="name"><ri:attachment ri:filename="list.xlsx" /></ac:parameter></ac:structured-macro><ac:structured-macro ac:name="children" />
		<script>evil()</script><style>p{}</style>
		<ac:adf-extension><ac:adf-node type="panel"><ac:adf-attribute key="panel-type">note</ac:adf-attribute><ac:adf-content><p>Once</p></ac:adf-content></ac:adf-node><ac:adf-fallback><p>Once</p></ac:adf-fallback></ac:adf-extension>`)
	if want := "[image: plan.png] [image: https://example.com/a.png]\n[macro jira: server=Jira, key=ABC-1] [macro view-file: name=list.xlsx][macro children]\nOnce"; got != want {
		t.Errorf("a wiki page reads %q", got)
	}
}

func TestTextThatLooksLikeMarkupStays(t *testing.T) {
	spec.Covers(t, "ATL-14")
	text := `Write <example> &amp; [literally] a < b`
	if got := fromJira(t, `{"type":"paragraph","content":[{"type":"text","text":"`+text+`"}]}`); got != text {
		t.Errorf("a Jira document reads %q", got)
	}
	escaped := strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;").Replace(text)
	if got := pageText("<p>" + escaped + "</p>"); got != text {
		t.Errorf("a wiki page reads %q", got)
	}
	got := pageText(`<ac:structured-macro ac:name="code"><ac:plain-text-body><![CDATA[<script>a && b</script> ]]]]><![CDATA[> ` + "```" + `]]></ac:plain-text-body></ac:structured-macro>`)
	if want := "````\n<script>a && b</script> ]]> ```\n````"; got != want {
		t.Errorf("code reads %q", got)
	}
	if got := pageText(`<p>first</p><p>a < b</p>`); got != "first\na\n[the rest of this page cannot be read]" {
		t.Errorf("a damaged page reads %q", got)
	}
}

func TestADeepDocumentIsCut(t *testing.T) {
	spec.Covers(t, "ATL-18")
	nested := func(depth int) string {
		return strings.Repeat(`{"type":"bulletList","content":[{"type":"listItem","content":[`, depth) + `{"type":"text","text":"end"}` + strings.Repeat(`]}]}`, depth)
	}
	if got := fromJira(t, nested(20)); !strings.HasSuffix(got, "- end") {
		t.Errorf("20 lists in each other end with %q", got[max(0, len(got)-20):])
	}
	if got := fromJira(t, nested(2000)); !strings.HasSuffix(got, "[…]") {
		t.Errorf("2000 lists in each other end with %q", got[max(0, len(got)-20):])
	}
	for _, tag := range []string{"b", "ul", "blockquote"} {
		growsWithItsSize(t, 200_000, func(depth int) {
			deep := strings.Repeat("<"+tag+">", depth) + "end" + strings.Repeat("</"+tag+">", depth)
			if got := pageText(deep); !strings.HasSuffix(got, "[…]") || strings.Contains(got, "end") {
				t.Errorf("many <%s> in each other end with %q", tag, got[max(0, len(got)-20):])
			}
		})
	}
	for depth, want := range map[int]string{60: "end", 61: "[…]"} {
		if got := pageText(strings.Repeat("<div>", depth) + "end" + strings.Repeat("</div>", depth)); got != want {
			t.Errorf("%d parts in each other read %q", depth, got)
		}
	}
}

func growsWithItsSize(t *testing.T, size int, read func(size int)) {
	t.Helper()
	took := func(size int) time.Duration {
		start := time.Now()
		read(size)
		return time.Since(start)
	}
	if tenth, whole := took(size/10), took(size); whole > 5*time.Second && whole > 60*tenth {
		t.Errorf("a document of a size of %d takes %s, one of a tenth %s", size, whole, tenth)
	}
}

func TestADocumentDoesNotHoldTheBotUp(t *testing.T) {
	spec.Covers(t, "ATL-19")
	growsWithItsSize(t, 600_000, func(size int) {
		if got := pageText("<pre>" + strings.Repeat("`", size) + "</pre>"); len(got) != 3*size+4 {
			t.Errorf("code of %d backticks arrives with %d bytes", size, len(got))
		}
	})
	for name, tags := range map[string][2]string{"quotes": {"<blockquote>", "</blockquote>"}, "lists": {"<ul><li>", "</li></ul>"}} {
		growsWithItsSize(t, 300_000, func(size int) {
			got := pageText(strings.Repeat(tags[0], 25) + "<pre>" + strings.Repeat("ä\n", size) + "</pre>" + strings.Repeat(tags[1], 25))
			if len(got) > 4_000_010 || strings.HasSuffix(got, "[…]") != (size == 300_000) || !utf8.ValidString(got) {
				t.Errorf("%d lines in %s arrive with %d bytes and end with %q", size, name, len(got), got[len(got)-20:])
			}
		})
	}
}
