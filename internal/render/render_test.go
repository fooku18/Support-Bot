package render_test

import (
	"encoding/json"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"testing"

	"lumi/internal/render"
	"lumi/internal/spec"
)

func plainJSON(t *testing.T, v any) any {
	t.Helper()
	raw, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	var out any
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func same(t *testing.T, got any, want string) {
	t.Helper()
	var w any
	if err := json.Unmarshal([]byte(want), &w); err != nil {
		t.Fatalf("%v in %s", err, want)
	}
	if g := plainJSON(t, got); !reflect.DeepEqual(g, w) {
		raw, _ := json.MarshalIndent(g, "", " ")
		t.Fatalf("got\n%s\nwant\n%s", raw, want)
	}
}

func quote(s string) string {
	raw, _ := json.Marshal(s)
	return string(raw)
}

func markdown(text string) string { return `{"type":"markdown","text":` + quote(text) + `}` }

func best(text string) render.Shown { return render.Show(text)[0] }

const chartInput = `{"type":"line","title":"Requests per hour (M)","categories":["00","01"],"series":[{"name":"Today","values":[3.6,-0.5]},{"name":"Yesterday","values":[3,3.2]}],"x_label":"Hour (UTC)","y_label":"Requests (M)"}`

const chartBlock = `{"type":"data_visualization","title":"Requests per hour (M)","chart":{"type":"line",
	"series":[{"name":"Today","data":[{"label":"00","value":3.6},{"label":"01","value":-0.5}]},{"name":"Yesterday","data":[{"label":"00","value":3},{"label":"01","value":3.2}]}],
	"axis_config":{"categories":["00","01"],"x_label":"Hour (UTC)","y_label":"Requests (M)"}}}`

func fence(input string) string { return "```chart\n" + input + "\n```" }

func TestChartsStandWhereTheirBlockWas(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLK-14", "SLK-24")
	text := "Traffic is up.\n\n" + fence(chartInput) + "\n\n    indented code"
	same(t, best(text).Blocks, "["+markdown("Traffic is up.")+","+chartBlock+","+markdown("    indented code")+"]")
	pie := `{"type":"pie","title":"Share","categories":["DE","PL"],"series":[{"name":"Requests","values":[30.4,6.3]}]}`
	same(t, best(fence(pie)).Blocks, `[{"type":"data_visualization","title":"Share","chart":{"type":"pie","segments":[{"label":"DE","value":30.4},{"label":"PL","value":6.3}]}}]`)

	many := best(strings.Join([]string{fence(chartInput), fence(`{"type":"radar"}`), fence(chartInput), fence(chartInput)}, "\n\n"))
	same(t, many.Blocks, "["+chartBlock+","+markdown("_Chart not shown._")+","+chartBlock+","+markdown("_Chart not shown._")+"]")

	same(t, best(strings.ReplaceAll("Up.\n"+fence(chartInput)+"\n"+table, "\n", "\r\n")).Blocks[1], chartBlock)

	for _, text := range []string{
		"Example:\n````markdown\n" + fence(chartInput) + "\n````\nDone.",
		"Start.\n\n```chart\n" + chartInput,
		"Plain answer.\n\n```js\nconst x = 1;\n```",
	} {
		same(t, best(text).Blocks, "["+markdown(text)+"]")
	}
}

func TestChartLimits(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLK-27")
	names := func(n int, format string) []string {
		out := make([]string, n)
		for i := range out {
			out[i] = fmt.Sprintf(format, i)
		}
		return out
	}
	chart := func(change func(c *render.ChartSpec)) render.ChartSpec {
		c := render.ChartSpec{Type: "bar", Title: "T", Categories: []string{"a", "b"}, Series: []render.Series{{Name: "s", Values: []render.Number{1, 2}}}}
		change(&c)
		return c
	}
	series := func(n, values int) []render.Series {
		var out []render.Series
		for _, name := range names(n, "s%d") {
			out = append(out, render.Series{Name: name, Values: slices.Repeat([]render.Number{1}, values)})
		}
		return out
	}
	for name, c := range map[string]struct {
		change func(c *render.ChartSpec)
		ok     bool
	}{
		"the largest": {func(c *render.ChartSpec) {
			c.Title, c.XLabel, c.YLabel = strings.Repeat("ü", 50), strings.Repeat("x", 50), strings.Repeat("y", 50)
			c.Categories, c.Series = names(20, "category %011d"), series(12, 20)
		}, true},
		"unknown type":         {func(c *render.ChartSpec) { c.Type = "scatter" }, false},
		"no title":             {func(c *render.ChartSpec) { c.Title = " " }, false},
		"long title":           {func(c *render.ChartSpec) { c.Title = strings.Repeat("x", 51) }, false},
		"long axis label":      {func(c *render.ChartSpec) { c.YLabel = strings.Repeat("x", 51) }, false},
		"long category":        {func(c *render.ChartSpec) { c.Categories[0] = strings.Repeat("x", 21) }, false},
		"repeated category":    {func(c *render.ChartSpec) { c.Categories[0] = "b" }, false},
		"no categories":        {func(c *render.ChartSpec) { c.Categories, c.Series = nil, series(1, 0) }, false},
		"21 categories":        {func(c *render.ChartSpec) { c.Categories, c.Series = names(21, "%d"), series(1, 21) }, false},
		"no series":            {func(c *render.ChartSpec) { c.Series = nil }, false},
		"13 series":            {func(c *render.ChartSpec) { c.Series = series(13, 2) }, false},
		"long series name":     {func(c *render.ChartSpec) { c.Series[0].Name = strings.Repeat("x", 21) }, false},
		"repeated series":      {func(c *render.ChartSpec) { c.Series = append(c.Series, c.Series[0]) }, false},
		"a missing number":     {func(c *render.ChartSpec) { c.Series[0].Values = []render.Number{1} }, false},
		"a pie with a zero":    {func(c *render.ChartSpec) { c.Type, c.Series[0].Values = "pie", []render.Number{1, 0} }, false},
		"a pie of two series":  {func(c *render.ChartSpec) { c.Type, c.Series = "pie", series(2, 2) }, false},
		"a pie of one series":  {func(c *render.ChartSpec) { c.Type = "pie" }, true},
		"a pie of 12":          {func(c *render.ChartSpec) { c.Type, c.Categories, c.Series = "pie", names(12, "%d"), series(1, 12) }, true},
		"a pie of 13":          {func(c *render.ChartSpec) { c.Type, c.Categories, c.Series = "pie", names(13, "%d"), series(1, 13) }, false},
		"a line below nothing": {func(c *render.ChartSpec) { c.Type, c.Series[0].Values = "line", []render.Number{-1, 0} }, true},
	} {
		t.Run(name, func(t *testing.T) {
			spec := chart(c.change)
			_, err := spec.Block()
			if (err == nil) != c.ok {
				t.Fatalf("error %v, want a valid chart: %v", err, c.ok)
			}
			shown := best(spec.Fence())
			if drawn := shown.Blocks[0].(render.Block)["type"] == "data_visualization"; drawn != c.ok {
				t.Fatalf("drawn: %v, want %v", drawn, c.ok)
			}
		})
	}
	for _, input := range []string{`{"type":`, `[]`, `{"type":"bar","title":"T","categories":["a"],"series":[{"name":"s","values":[null]}]}`, `{"type":"bar","title":"T","categories":["a"],"series":[{"name":"s","values":["1"]}]}`} {
		same(t, best(fence(input)).Blocks, "["+markdown("_Chart not shown._")+"]")
	}
}

const (
	table     = "| Service | State |\n| --- | --- |\n| API | Ready |"
	tableHead = `{"type":"table","column_settings":[{"is_wrapped":true},{"is_wrapped":true}],"rows":[[{"type":"raw_text","text":"Service"},{"type":"raw_text","text":"State"}]`
)

func raw(text string) string { return `{"type":"raw_text","text":` + quote(text) + `}` }

func rich(elements string) string {
	return `{"type":"rich_text","elements":[{"type":"rich_text_section","elements":[` + elements + `]}]}`
}

func TestTheFirstTableIsNative(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLK-13")
	empty := `{"type":"rich_text","elements":[]}`
	code := func(text string) string {
		return rich(`{"type":"text","text":` + quote(text) + `,"style":{"code":true}}`)
	}
	for name, c := range map[string]struct{ rows, cells string }{
		"plain":                  {"| API | Ready |", "[" + raw("API") + "," + raw("Ready") + "]"},
		"without outer pipes":    {"API | Ready", "[" + raw("API") + "," + raw("Ready") + "]"},
		"a short row":            {"| Jobs |", "[" + raw("Jobs") + "," + empty + "]"},
		"too many cells":         {"| Worker | Paused | more |", "[" + raw("Worker") + "," + raw("Paused | more") + "]"},
		"a pipe in code":         {"| `ps aux | grep node` | x |", "[" + code("ps aux | grep node") + "," + raw("x") + "]"},
		"backticks in code":      {"| ``echo `cmd` | cat`` | x |", "[" + code("echo `cmd` | cat") + "," + raw("x") + "]"},
		"an escaped pipe":        {`| API\|Worker | x |`, "[" + raw("API|Worker") + "," + raw("x") + "]"},
		"a line break":           {"| API<br>Jobs<BR/>x | `<br>` |", "[" + raw("API\nJobs\nx") + "," + code("<br>") + "]"},
		"a divider in the body":  {"|---|---:|\n| Total | 3 |", "[" + raw("Total") + "," + raw("3") + "]"},
		"single dashes are data": {"| - | - |", "[" + raw("-") + "," + raw("-") + "]"},
		"underscores in a name":  {"| team__shop__api | 2 ** 3 ** 4 |", "[" + raw("team__shop__api") + "," + raw("2 ** 3 ** 4") + "]"},
		"formatting": {"| **API** uses `GET` ([docs](https://example.com/a)) | **See [MR !12](https://example.com/x)** |",
			"[" + rich(`{"type":"text","text":"API","style":{"bold":true}},{"type":"text","text":" uses "},{"type":"text","text":"GET","style":{"code":true}},{"type":"text","text":" ("},{"type":"link","text":"docs","url":"https://example.com/a"},{"type":"text","text":")"}`) + "," +
				rich(`{"type":"text","text":"See ","style":{"bold":true}},{"type":"link","text":"MR !12","url":"https://example.com/x","style":{"bold":true}}`) + "]"},
	} {
		t.Run(name, func(t *testing.T) {
			shown := best("Before\n| Service | State |\n| :-- | --: |\n" + c.rows + "\nAfter")
			same(t, shown.Blocks, "["+markdown("Before")+","+tableHead+","+c.cells+"]},"+markdown("After")+"]")
		})
	}
	example := "~~~~md\n" + table + "\n~~~~"
	same(t, best(example+"\n"+table).Blocks, "["+markdown(example)+","+tableHead+",["+raw("API")+","+raw("Ready")+"]]}]")
	for _, text := range []string{"\n  a | b  \n", "    " + strings.ReplaceAll(table, "\n", "\n    ")} {
		same(t, best(text).Blocks, "["+markdown(text)+"]")
	}
}

func TestTableLimits(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLK-26")
	kinds := func(text string) string {
		var out []string
		for _, b := range best(text).Blocks {
			out = append(out, b.(render.Block)["type"].(string))
		}
		return strings.Join(out, " ")
	}
	row := strings.TrimSuffix(strings.Repeat("12345|", 20), "|")
	largest := row + "\n" + strings.TrimSuffix(strings.Repeat("---|", 20), "|") + strings.Repeat("\n"+row, 99)
	wide := strings.TrimSuffix(strings.Repeat("cell|", 21), "|")
	for name, c := range map[string]struct{ text, want string }{
		"100 rows, 20 columns, 10,000 characters": {largest, "table"},
		"101 rows":               {table + strings.Repeat("\n| API | Ready |", 99), "markdown"},
		"21 columns":             {wide + "\n" + strings.TrimSuffix(strings.Repeat("---|", 21), "|") + "\n" + wide, "markdown"},
		"10,001 characters":      {strings.Replace(table, "Ready", strings.Repeat("x", 10001-len("ServiceStateAPI")), 1), "markdown"},
		"a second table":         {table + "\n\ntext\n\n" + table, "table markdown"},
		"one that fits is later": {strings.Replace(table, "Ready", strings.Repeat("x", 10000), 1) + "\n\n" + table, "markdown table"},
	} {
		if got := kinds(c.text); got != c.want {
			t.Errorf("%s: %s, want %s", name, got, c.want)
		}
	}
	second := best(table + "\n\n" + table).Blocks[1]
	same(t, second, markdown("Service, State\n- API, Ready"))
	short := "A|B|C\n-|-|-\n" + strings.TrimSuffix(strings.Repeat("1|2|3\n", 120), "\n")
	same(t, best("Before\n"+short+"\nAfter").Blocks, "["+markdown("Before\n"+short+"\nAfter")+"]")
}

func TestNotificationText(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLK-15", "SLK-25")
	shown := best("Up.\n\n" + fence(chartInput) + "\n\n" + table)
	if want := "Up.\n\n[Chart: Requests per hour (M)]\n\nService, State\n- API, Ready"; shown.Text != want {
		t.Fatalf("got %q, want %q", shown.Text, want)
	}
	if got := best("| A | B | C |\n| --- | --- | --- |\n| 1 |").Text; got != "A, B, C\n- 1, , " {
		t.Fatalf("a list with a missing cell: %q", got)
	}
	exact := strings.Repeat("x", 3900)
	if got := best(exact).Text; got != exact {
		t.Fatalf("a text that fits was cut to %d", len(got))
	}
	line := strings.Repeat("a sentence about a tree. ", 5)
	long := strings.Repeat(line+"\n", 80)
	got := best(long)
	head, cut := strings.CutSuffix(got.Text, " …")
	if !cut || len(got.Text) > 3900 || len(got.Text) < 3700 || !strings.HasSuffix(head, "tree.") {
		t.Fatalf("%d characters: …%q", len(got.Text), got.Text[max(0, len(got.Text)-40):])
	}
	same(t, got.Blocks, "["+markdown(long)+"]")
	if got := best(strings.Repeat("z", 3897) + strings.Repeat("😀", 20)).Text; got != strings.Repeat("z", 3897)+" …" {
		t.Fatalf("cut within a character: …%q", got[len(got)-20:])
	}
}

func TestSimplerForms(t *testing.T) {
	t.Parallel()
	forms := render.Show("**Up.**\n\n" + fence(chartInput) + "\n\n" + table)
	if len(forms) != 3 {
		t.Fatalf("%d forms", len(forms))
	}
	simple := "**Up.**\n\n_Chart not shown._\n\nService, State\n- API, Ready"
	same(t, forms[1].Blocks, "["+markdown(simple)+"]")
	if forms[1].Text != simple || forms[2].Text != simple || forms[2].Blocks != nil {
		t.Fatalf("%+v", forms[1:])
	}
	if forms := render.Show("Up."); len(forms) != 2 || len(forms[0].Blocks) != 1 || forms[1].Blocks != nil {
		t.Fatalf("%+v", forms)
	}
}

func TestNobodyIsNotifiedAtOnce(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLK-18")
	for text, want := range map[string]string{
		"<!here> look":                                                "@here look",
		"<!channel|channel> and <!everyone>":                          "@channel and @everyone",
		"`<!here>` in code":                                           "`@here` in code",
		"ask <!subteam^S0123456789|@team-web>":                        "ask @team-web",
		"ask <!subteam^S0123456789>":                                  "ask the group S0123456789",
		"<!subteam^S0123456789|<!here>>":                              "@here",
		"<!here|here>, <!Channel |x>, <!group> and <!everyone\\|all>": "@here, @channel, @group and @everyone",
		"<!-- here --> <!DOCTYPE html> <!hereabouts>":                 "<!-- here --> <!DOCTYPE html> <!hereabouts>",
		"<!subteam^S0123456789|<!subteam^S0123456780|x>>":             "x",
		"<@U0123456789> at <!date^1^{time}|now> in <#C0123456789>":    "<@U0123456789> at <!date^1^{time}|now> in <#C0123456789>",
	} {
		for _, shown := range render.Show(text) {
			if shown.Text != want {
				t.Errorf("%q becomes %q, want %q", text, shown.Text, want)
			}
			if shown.Blocks != nil {
				same(t, shown.Blocks, "["+markdown(want)+"]")
			}
		}
	}
	hidden := "| A | B |\n|---|---|\n| <!here> | <!channel\\|x> |\n| <!subteam^S0123456789\\|x> | |\n"
	titled := fence(`{"type":"pie","title":"\u003c!here\u003e now","categories":["a"],"series":[{"name":"s","values":[1]}]}`)
	for _, text := range []string{hidden, hidden + "\ntext\n\n" + hidden, titled} {
		for _, shown := range render.Show(text) {
			if strings.Contains(shown.Text, "<!") {
				t.Errorf("%s becomes the text %q", text, shown.Text)
			}
			for _, b := range shown.Blocks {
				if b := b.(render.Block); b["type"] == "markdown" && strings.Contains(b["text"].(string), "<!") {
					t.Errorf("%s becomes %q", text, b["text"])
				}
			}
		}
	}
}

func lines(characters int) string {
	var b strings.Builder
	for n := 1; b.Len() < characters; n++ {
		fmt.Fprintf(&b, "Line %05d of the long answer.\n", n)
	}
	return b.String()[:characters]
}

func TestTheBeginningOfALongAnswer(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SLK-25")
	if _, long := render.Beginning(strings.Repeat("ü", 12_000)); long {
		t.Fatal("an answer that fits was split")
	}
	if _, long := render.Beginning(strings.Repeat("ü", 12_001)); !long {
		t.Fatal("an answer that does not fit was not split")
	}
	intro := "Summary.\n\n" + strings.Repeat("x", 2000)
	code := "```ts\n" + strings.Repeat("const a = 1;\n", 2000) + "```\n"
	for name, c := range map[string]struct {
		text string
		ok   func(head string) bool
	}{
		"ends at a line": {lines(16_000), func(head string) bool {
			return strings.HasSuffix(head, "of the long answer.") && len(head) > 2900
		}},
		"ends at a paragraph": {intro + "\n\n" + strings.Repeat("y ", 7000), func(head string) bool { return head == intro }},
		"ends before code":    {intro + "\n\n" + code, func(head string) bool { return head == intro }},
		"closes its code": {code, func(head string) bool {
			return strings.HasPrefix(head, "```ts\nconst a = 1;") && strings.HasSuffix(head, "\n```") && strings.Count(head, "```") == 2
		}},
		"closes code of one line": {"```json\n" + strings.Repeat("[1],", 5000) + "\n```", func(head string) bool {
			return strings.HasPrefix(head, "```json\n[1],") && strings.HasSuffix(head, "\n```") && len(head) == 3000
		}},
		"has no line to end at": {strings.Repeat("a", 2999) + "😀" + strings.Repeat("b", 20_000), func(head string) bool {
			return head == strings.Repeat("a", 2999)
		}},
	} {
		t.Run(name, func(t *testing.T) {
			head, long := render.Beginning(c.text)
			if !long || len(head) > 3000 || !strings.HasPrefix(c.text, strings.TrimSuffix(head, "\n```")) || !c.ok(head) {
				t.Fatalf("long %v, %d characters: %q … %q", long, len(head), head[:min(20, len(head))], head[max(0, len(head)-40):])
			}
		})
	}
}
