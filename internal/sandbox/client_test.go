package sandbox_test

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"lumi/internal/sandbox"
	"lumi/internal/spec"
)

func TestASandboxThatWasTakenOverHarmsNobodyElse(t *testing.T) {
	t.Parallel()
	spec.Covers(t, "SBX-34")
	inside := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		t.Error("the server asks an address the sandbox names")
		w.Write([]byte(`{"answer":"internal"}`))
	}))
	defer inside.Close()
	over := make(chan struct{})
	taken := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/endless":
			for chunk := []byte(strings.Repeat(" ", 1<<20)); ; {
				if _, err := w.Write(chunk); err != nil {
					return
				}
			}
		case "/v1/pack":
			w.Header().Set(sandbox.AnswerHeader, "e30=")
			w.WriteHeader(http.StatusOK)
			w.(http.Flusher).Flush()
			<-over
		default:
			http.Redirect(w, r, inside.URL, http.StatusTemporaryRedirect)
		}
	}))
	defer taken.Close()
	defer close(over)
	c := &sandbox.Client{Base: taken.URL, Key: "the key", HTTP: http.DefaultClient, Patience: time.Millisecond, Longest: 200 * time.Millisecond}
	lost := func(what string, err error) {
		t.Helper()
		if _, gone := errors.AsType[*sandbox.Lost](err); !gone {
			t.Errorf("%s gives %v", what, err)
		}
	}
	_, err := sandbox.Call[sandbox.Answer](t.Context(), c, "past", struct{}{})
	lost("a call that is sent elsewhere", err)
	_, err = c.Media(t.Context(), "video.mp4")
	lost("a video from elsewhere", err)
	_, _, err = c.Pack(t.Context(), sandbox.Pack{Name: "app"}, 1<<20)
	lost("a bundle that never ends", err)
	if _, err := sandbox.Call[sandbox.Answer](t.Context(), c, "endless", struct{}{}); !sandbox.Is(err, sandbox.TooLarge) {
		t.Errorf("an answer without an end gives %v", err)
	}
}
