package docker

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"lumi/internal/coding/box"
	"lumi/internal/sandbox"
)

const (
	apiVersion  = "/v1.44"
	owner       = "lumi.sandbox"
	mostMemory  = 8 << 30
	mostPids    = 4096
	longestCall = time.Minute
	longestPull = 15 * time.Minute
)

type Runtime struct {
	Installation string
	Image        string
	Network      string
	Proxy        string
	base         string
	http         *http.Client
}

func New(host, installation, image, network, proxy string) (*Runtime, error) {
	r := &Runtime{Installation: installation, Image: image, Network: network, Proxy: proxy}
	at, err := url.Parse(cmp.Or(host, "unix:///var/run/docker.sock"))
	if err != nil {
		return nil, fmt.Errorf("DOCKER_HOST: %w", err)
	}
	switch at.Scheme {
	case "unix":
		r.base = "http://docker"
		r.http = &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", at.Path)
		}}}
	case "tcp":
		r.base = "http://" + at.Host
		r.http = &http.Client{Transport: &http.Transport{}}
	default:
		return nil, fmt.Errorf("DOCKER_HOST: %s is not a unix:// or tcp:// address", host)
	}
	return r, nil
}

type refused struct {
	status  int
	message string
}

func (r *refused) Error() string { return "Docker: " + r.message }

func status(err error) int {
	if r, ok := errors.AsType[*refused](err); ok {
		return r.status
	}
	return 0
}

func (r *Runtime) call(ctx context.Context, method, path string, in, out any) error {
	ctx, cancel := context.WithTimeout(ctx, longestCall)
	defer cancel()
	res, err := r.send(ctx, method, path, in)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if out == nil {
		_, err = io.Copy(io.Discard, res.Body)
		return err
	}
	return json.NewDecoder(res.Body).Decode(out)
}

func (r *Runtime) send(ctx context.Context, method, path string, in any) (*http.Response, error) {
	var body io.Reader
	if in != nil {
		raw, err := json.Marshal(in)
		if err != nil {
			return nil, err
		}
		body = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, r.base+apiVersion+path, body)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := r.http.Do(req)
	if err != nil {
		return nil, fmt.Errorf("cannot reach Docker: %w", err)
	}
	if res.StatusCode < 400 {
		return res, nil
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(res.Body, 1<<16))
	var said struct{ Message string }
	json.Unmarshal(raw, &said)
	return nil, &refused{res.StatusCode, cmp.Or(said.Message, strings.TrimSpace(string(raw)), res.Status)}
}

var capabilities = []string{
	"AUDIT_WRITE", "CHOWN", "DAC_OVERRIDE", "FOWNER", "FSETID", "KILL", "MKNOD", "NET_ADMIN", "NET_BIND_SERVICE",
	"NET_RAW", "SETFCAP", "SETGID", "SETPCAP", "SETUID", "SYS_ADMIN", "SYS_CHROOT", "SYS_PTRACE",
}

type object map[string]any

func (r *Runtime) wanted(s box.Spec) object {
	env := []string{sandbox.KeyHash + "=" + s.KeyHash(), "SANDBOX_RUNC=1"}
	if r.Proxy != "" {
		env = append(env, "HTTP_PROXY="+r.Proxy, "HTTPS_PROXY="+r.Proxy, "NO_PROXY=localhost,127.0.0.1,::1")
	}
	mounts := []object{{"Type": "volume", "Target": sandbox.Root}}
	if s.Cache != "" {
		mounts = append(mounts, object{"Type": "volume", "Source": s.Cache, "Target": sandbox.Cache, "VolumeOptions": object{"Labels": object{owner: r.Installation}}})
	}
	return object{
		"Image": r.Image, "Env": env, "Labels": object{owner: r.Installation},
		"HostConfig": object{
			"NetworkMode": r.Network, "Mounts": mounts, "CapDrop": []string{"ALL"}, "CapAdd": capabilities, "SecurityOpt": []string{"apparmor=unconfined", "seccomp=unconfined"},
			"Memory": mostMemory, "MemorySwap": mostMemory, "PidsLimit": mostPids, "LogConfig": object{"Type": "json-file", "Config": object{"max-size": "10m", "max-file": "1"}},
		},
	}
}

func (r *Runtime) Create(ctx context.Context, s box.Spec) error {
	create := func() error {
		return r.call(ctx, "POST", "/containers/create?name="+url.QueryEscape(s.Name), r.wanted(s), nil)
	}
	err := create()
	if status(err) == http.StatusNotFound {
		if err := r.pull(ctx); err != nil {
			return err
		}
		err = create()
	}
	if err != nil && status(err) != http.StatusConflict {
		return err
	}
	return r.call(ctx, "POST", "/containers/"+s.Name+"/start", nil, nil)
}

func (r *Runtime) pull(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, longestPull)
	defer cancel()
	res, err := r.send(ctx, "POST", "/images/create?fromImage="+url.QueryEscape(tagged(r.Image)), nil)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	for lines := json.NewDecoder(res.Body); ; {
		var line struct{ Error string }
		err := lines.Decode(&line)
		switch {
		case errors.Is(err, io.EOF):
			return nil
		case err != nil:
			return fmt.Errorf("the image %s was not pulled completely: %w", r.Image, err)
		case line.Error != "":
			return fmt.Errorf("the image %s cannot be pulled: %s", r.Image, line.Error)
		}
	}
}

func tagged(image string) string {
	if last := image[strings.LastIndex(image, "/")+1:]; strings.ContainsAny(last, ":@") {
		return image
	}
	return image + ":latest"
}

func (r *Runtime) Look(ctx context.Context, name string) (box.Found, error) {
	var c struct {
		State struct {
			Status    string
			OOMKilled bool
			ExitCode  int
			Error     string
		}
		NetworkSettings struct {
			Networks map[string]struct{ IPAddress string }
		}
	}
	err := r.call(ctx, "GET", "/containers/"+name+"/json", nil, &c)
	if status(err) == http.StatusNotFound {
		return box.Found{Reason: "its container does not exist"}, nil
	}
	if err != nil {
		return box.Found{}, err
	}
	switch c.State.Status {
	case "running":
		address := c.NetworkSettings.Networks[r.Network].IPAddress
		if address == "" {
			return box.Found{State: box.Starting, Reason: "it has no address in the network " + r.Network}, nil
		}
		return box.Found{State: box.Running, Address: fmt.Sprintf("http://%s:%d", address, sandbox.Port)}, nil
	case "restarting":
		return box.Found{State: box.Starting, Reason: cmp.Or(c.State.Error, "its container is restarting")}, nil
	case "created":
		return box.Found{Reason: cmp.Or(c.State.Error, "its container was never started")}, nil
	case "exited", "dead":
		if c.State.OOMKilled {
			return box.Found{Reason: "it ran out of memory"}, nil
		}
		return box.Found{Reason: cmp.Or(c.State.Error, fmt.Sprintf("its container ended with exit code %d", c.State.ExitCode))}, nil
	}
	return box.Found{Reason: "its container is " + c.State.Status}, nil
}

func (r *Runtime) List(ctx context.Context) ([]string, error) {
	filter, err := json.Marshal(object{"label": []string{owner + "=" + r.Installation}})
	if err != nil {
		return nil, err
	}
	var all []struct{ Names []string }
	if err := r.call(ctx, "GET", "/containers/json?all=true&filters="+url.QueryEscape(string(filter)), nil, &all); err != nil {
		return nil, err
	}
	var names []string
	for _, c := range all {
		if len(c.Names) > 0 {
			names = append(names, strings.TrimPrefix(c.Names[0], "/"))
		}
	}
	return names, nil
}

func (r *Runtime) Delete(ctx context.Context, name string) error {
	err := r.call(ctx, "DELETE", "/containers/"+name+"?force=true&v=true", nil, nil)
	if status(err) == http.StatusNotFound || status(err) == http.StatusConflict {
		return nil
	}
	return err
}

func (r *Runtime) DropCache(ctx context.Context, name string) error {
	err := r.call(ctx, "DELETE", "/volumes/"+name, nil, nil)
	if status(err) == http.StatusNotFound {
		return nil
	}
	return err
}
