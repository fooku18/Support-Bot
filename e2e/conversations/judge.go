package conversations

import (
	"strings"

	"lumi/e2e/fakemodel"
)

func Judge(r fakemodel.Request) *fakemodel.Reply {
	text := r.AllText()
	if _, newest, ok := strings.Cut(text, "Newest message, from Writer:\n"); ok {
		text = newest
	}
	switch {
	case strings.Contains(text, noVerdict):
		return &fakemodel.Reply{Status: 500}
	case strings.Contains(text, forNobody):
		return fakemodel.Verdict(false)
	}
	return fakemodel.Verdict(true)
}
