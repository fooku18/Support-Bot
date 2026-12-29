package fakehost

import (
	"encoding/json"
	"io"
	"net/http"
	"sync"
	"testing"
)

type Answers map[string]any

type Log struct {
	mu   sync.Mutex
	seen []Seen
}

type Seen struct {
	Method, Host, Path, Authorization, Body string
	Query                                   map[string][]string
}

func (l *Log) Take() []Seen {
	l.mu.Lock()
	defer l.mu.Unlock()
	seen := l.seen
	l.seen = nil
	return seen
}

func Serve(t testing.TB, answers Answers) (*http.Client, *Log) {
	log := &Log{}
	return New(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		log.mu.Lock()
		defer log.mu.Unlock()
		log.seen = append(log.seen, Seen{r.Method, r.Host, r.URL.Path, r.Header.Get("Authorization"), string(body), r.URL.Query()})
		switch answer := answers[r.Host+r.URL.Path].(type) {
		case nil:
			w.WriteHeader(http.StatusNotFound)
			io.WriteString(w, `{"message":"not found"}`)
		case string:
			io.WriteString(w, answer)
		case func(http.ResponseWriter, *http.Request):
			answer(w, r)
		default:
			json.NewEncoder(w).Encode(answer)
		}
	})), log
}
