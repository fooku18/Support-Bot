package weblink_test

import (
	"slices"
	"strings"
	"testing"

	"lumi/internal/spec"
	"lumi/internal/weblink"
)

func TestWhereALinkBeginsAndEnds(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WEB-8")
	for text, want := range map[string][]string{
		"See <https://example.com/a?b=1&c=2|the page>, <https://www.example.org/x> and https://example.net/path/(v2). Also http://example.com/plain.": {
			"https://example.com/a?b=1&c=2", "https://www.example.org/x", "https://example.net/path/(v2)", "http://example.com/plain",
		},
		"no links, only example.com, https:// and ftp://example.com/": nil,
		"Read https://example.com/?q=value!":                          {"https://example.com/?q=value"},
		"<https://example.com/?q=value!>":                             {"https://example.com/?q=value!"},
		"(see https://example.com/a_(b)).":                            {"https://example.com/a_(b)"},
		"(see https://example.com/a)":                                 {"https://example.com/a"},
		"https://example.com/a\u00a0and https://example.com/b\u3000.": {"https://example.com/a", "https://example.com/b"},
		"[https://example.com/x] *HTTPS://example.com/y*":             {"https://example.com/x", "HTTPS://example.com/y"},
	} {
		if got := weblink.In(text); !slices.Equal(got, want) {
			t.Errorf("%s: %q", text, got)
		}
	}
}

func TestOneFormOfAnAddress(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "WEB-8", "WEB-13", "WEB-19")
	for given, want := range map[string]string{
		"https://bücher.example/a?q=1":                     "https://xn--bcher-kva.example/a?q=1",
		"https://XN--BCHER-KVA.example":                    "https://xn--bcher-kva.example/",
		"http://BÜCHER。example:80":                         "http://xn--bcher-kva.example/",
		"https://bücher.internal/":                         "",
		"http://１２７.0.0.1/":                                "",
		"https://\u200b.example/":                          "",
		"https://EXAMPLE.com:443/a?q=1#frag":               "https://example.com/a?q=1",
		"HTTPS://example.com.":                             "https://example.com/",
		"http://example.com:443/a/":                        "http://example.com:443/a/",
		"https://example.com/ä b?q=ä b":                    "https://example.com/%C3%A4%20b?q=%C3%A4%20b",
		"https://example.com/a%2Fb?q=%c3":                  "https://example.com/a%2Fb?q=%c3",
		"https://user:pw@example.com/":                     "",
		"https://example.com:8443/":                        "",
		"ftp://example.com/":                               "",
		"http://127.0.0.1/":                                "",
		"http://2130706433/":                               "",
		"http://8.8.8.8/":                                  "",
		"http://[::1]/":                                    "",
		"http://localhost./":                               "",
		"http://admin-app/":                                "",
		"https://wiki.intranet/":                           "",
		"http://metadata.google.internal/":                 "",
		"https://example.com\\@internal.example/":          "",
		"https://example.com/" + strings.Repeat("x", 2030): "",
	} {
		if got, ok := weblink.Public(given); got != want || ok != (want != "") {
			t.Errorf("%s became %q", given, got)
		}
	}
}
