//go:build linux

package boxes

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"

	"lumi/internal/coding/box"
	"lumi/internal/sandbox"
)

const Network = "sandboxes"

type container struct {
	keyHash, cache, address string
}

var hosts atomic.Int32

func (p *Processes) Docker() (address string) {
	made := map[string]*container{}
	mux := http.NewServeMux()
	says := func(w http.ResponseWriter, status int, body any) {
		w.WriteHeader(status)
		json.NewEncoder(w).Encode(body)
	}
	handle := func(pattern string, do func(w http.ResponseWriter, r *http.Request, name string)) {
		method, path, _ := strings.Cut(pattern, " ")
		mux.HandleFunc(method+" /v1.44"+path, func(w http.ResponseWriter, r *http.Request) { do(w, r, r.PathValue("name")) })
	}
	gone := func(w http.ResponseWriter, name string) {
		says(w, 404, map[string]string{"message": "No such container: " + name})
	}
	handle("POST /containers/create", func(w http.ResponseWriter, r *http.Request, _ string) {
		var in struct {
			Env        []string
			HostConfig struct{ Mounts []struct{ Source string } }
		}
		name := r.URL.Query().Get("name")
		p.mu.Lock()
		defer p.mu.Unlock()
		if err := json.NewDecoder(r.Body).Decode(&in); err != nil || made[name] != nil {
			says(w, 409, map[string]string{"message": "The container name is already in use"})
			return
		}
		one := &container{}
		for _, e := range in.Env {
			if hash, ok := strings.CutPrefix(e, sandbox.KeyHash+"="); ok {
				one.keyHash = hash
			}
		}
		for _, m := range in.HostConfig.Mounts {
			one.cache += m.Source
		}
		n := hosts.Add(1)
		one.address = fmt.Sprintf("127.%d.%d.%d", 1+os.Getpid()%250, 1+n/250, 1+n%250)
		made[name] = one
		says(w, 201, map[string]any{"Id": name, "Warnings": []string{}})
	})
	handle("POST /containers/{name}/start", func(w http.ResponseWriter, _ *http.Request, name string) {
		if p.Dies != nil && p.Dies() {
			panic(http.ErrAbortHandler)
		}
		p.mu.Lock()
		defer p.mu.Unlock()
		one := made[name]
		if one == nil {
			gone(w, name)
			return
		}
		if p.all[name] == nil {
			if err := p.launch(name, one.keyHash, one.cache, fmt.Sprintf("%s:%d", one.address, sandbox.Port)); err != nil {
				says(w, 500, map[string]string{"message": err.Error()})
				return
			}
		}
		w.WriteHeader(204)
	})
	handle("GET /containers/{name}/json", func(w http.ResponseWriter, _ *http.Request, name string) {
		p.mu.Lock()
		one := made[name]
		p.mu.Unlock()
		if one == nil {
			gone(w, name)
			return
		}
		state := map[string]any{"Status": "created"}
		if p.Get(name) != nil {
			state["Status"] = "exited"
			if found, _ := p.Look(context.Background(), name); found.State == box.Running {
				state["Status"] = "running"
			}
		}
		says(w, 200, map[string]any{"State": state, "NetworkSettings": map[string]any{"Networks": map[string]any{Network: map[string]string{"IPAddress": one.address}}}})
	})
	handle("GET /containers/json", func(w http.ResponseWriter, _ *http.Request, _ string) {
		p.mu.Lock()
		defer p.mu.Unlock()
		out := []map[string]any{}
		for name := range made {
			out = append(out, map[string]any{"Names": []string{"/" + name}})
		}
		says(w, 200, out)
	})
	handle("DELETE /containers/{name}", func(w http.ResponseWriter, _ *http.Request, name string) {
		p.mu.Lock()
		known := made[name] != nil
		delete(made, name)
		p.mu.Unlock()
		if !known {
			gone(w, name)
			return
		}
		p.Delete(context.Background(), name)
		w.WriteHeader(204)
	})
	handle("DELETE /volumes/{name}", func(w http.ResponseWriter, _ *http.Request, name string) {
		p.DropCache(context.Background(), name)
		w.WriteHeader(204)
	})
	server := httptest.NewServer(mux)
	p.T.Cleanup(server.Close)
	return strings.Replace(server.URL, "http", "tcp", 1)
}
