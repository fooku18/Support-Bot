package render_test

import (
	"strings"
	"testing"
	"unicode/utf8"

	"lumi/internal/render"
	"lumi/internal/spec"
)

func TestTheFirstLineOfAText(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FLD-5", "FLD-6")
	for text, want := range map[string]string{
		"":                                  "",
		"\n\n---\n## **What** changed ##\n": "What changed",
		"__One__ and **two**\nthree":        "One and two",
		"a  b\tc\r\nd":                      "a b c",
		"…\n\"yes\"":                        `"yes"`,
		"!!!":                               "!!!",
		"2 * 3 ** 2":                        "2 * 3 ** 2",
	} {
		if got := render.FirstLine(text); got != want {
			t.Errorf("%q begins with %q, want %q", text, got, want)
		}
	}
	if got := render.Clip("one two three", 8); got != "one two…" {
		t.Errorf("cut to %q", got)
	}
}

func TestTheParts(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FLD-12")
	for text, want := range map[string]string{
		"## The **whole** thing": "*The whole thing*",
		"- a\n  * b":             "• a\n  • b",
		"**bold** `a < b` [x|y](https://e.example.com/a|b)": "*bold* `a &lt; b` <https://e.example.com/a%7Cb|x|y>",
		"<@U0123456789> & <!here>":                          "",
		"```\na ``` b\n```":                                 "",
		"| a | b |\n|---|---|\n| `1` | 2 |":                 "```\n| a | b |\n|---|---|\n| `1` | 2 |\n```",
		"```\n\n```\nafter":                                 "after",
		"```go\nnot closed":                                 "```\nnot closed\n```",
	} {
		got := strings.Join(render.Sections(text), "\n--\n")
		if want != "" && got != want {
			t.Errorf("%q becomes\n%s\nwant\n%s", text, got, want)
		}
		if strings.Contains(got, "<!") || strings.Contains(got, "<@") || strings.Count(got, "```")%2 != 0 {
			t.Errorf("%q becomes\n%s", text, got)
		}
	}
	for _, text := range []string{strings.Repeat("word ", 5000), strings.Repeat("x", 7000), "```\n" + strings.Repeat("x<", 7000) + "\n```", strings.Repeat("&<>", 3000)} {
		all := render.Sections(text)
		if len(all) < 3 {
			t.Errorf("%d parts", len(all))
		}
		for _, part := range all {
			if n := utf8.RuneCountInString(part); n > 3000 || n < 500 && part != all[len(all)-1] {
				t.Errorf("a part with %d characters", n)
			}
		}
	}
}

func TestAHeadingKeepsTheHashesOfItsText(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FLD-5", "FLD-12")
	for text, want := range map[string]string{
		"## C#": "C#", "## C# ##": "C#", "## C# ##  ": "C#", "# F# and C#": "F# and C#", "## Fix #5": "Fix #5", "## #5": "#5", "## Prices\t#": "Prices",
	} {
		if got := render.FirstLine(text); got != want {
			t.Errorf("%q begins with %q, want %q", text, got, want)
		}
		if got := strings.Join(render.Sections(text), "\n"); got != "*"+want+"*" {
			t.Errorf("%q becomes %q, want %q", text, got, "*"+want+"*")
		}
	}
	if got := render.Sections("## ##"); len(got) != 0 {
		t.Errorf("a heading without text becomes %q", got)
	}
}

func TestInlineCodeKeepsItsMarks(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FLD-5", "FLD-12")
	for text, want := range map[string]struct{ line, form string }{
		"## Fix `__init__`":                 {"Fix `__init__`", "*Fix* *`__init__`*"},
		"**Fix `__init__`**":                {"Fix `__init__`", "*Fix* *`__init__`*"},
		"__Fix `__init__`__":                {"Fix `__init__`", "*Fix* *`__init__`*"},
		"**`__init__` is missing**":         {"`__init__` is missing", "*`__init__`* *is missing*"},
		"## **`a ** b`** and **two**":       {"`a ** b` and two", "*`a ** b`* *and two*"},
		"Fix ``a ` __b__`` and **two**":     {"Fix ``a ` __b__`` and two", ""},
		"One ` alone and **two** __three__": {"One ` alone and two three", ""},
	} {
		if got := render.FirstLine(text); got != want.line {
			t.Errorf("%q begins with %q, want %q", text, got, want.line)
		}
		if got := strings.Join(render.Sections(text), "\n"); want.form != "" && got != want.form {
			t.Errorf("%q becomes %q, want %q", text, got, want.form)
		}
	}
}

func TestACutLosesNothingOfALongLine(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "FLD-12")
	for _, at := range []int{1, 1990, 2000, 3990} {
		line := strings.Repeat("a", at) + " " + strings.Repeat("b", 4000-at)
		parts := render.Sections("```\n" + line + "\n```")
		joined := ""
		for _, part := range parts {
			joined += strings.ReplaceAll(strings.TrimSuffix(strings.TrimPrefix(part, "```\n"), "\n```"), "\n", "")
		}
		if len(parts) < 2 || joined != line {
			t.Errorf("a space at %d: %d parts with %d of %d characters", at, len(parts), len(joined), len(line))
		}
	}
}
