package kubernetes

import (
	"bytes"
	"cmp"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"lumi/internal/coding/box"
	"lumi/internal/sandbox"
)

const (
	ServiceAccount = "/var/run/secrets/kubernetes.io/serviceaccount"
	longestCall    = 30 * time.Second
	grace          = 5
)

type Runtime struct {
	Installation string
	Image        string
	Proxy        string
	Template     Template
	base         string
	account      string
	namespace    string
	http         *http.Client
}

func New(env func(string) string, account, installation, image, proxy string, t Template) (*Runtime, error) {
	host, port := env("KUBERNETES_SERVICE_HOST"), env("KUBERNETES_SERVICE_PORT")
	if host == "" || port == "" {
		return nil, errors.New("SANDBOX_POD_TEMPLATE needs the server to run in a pod: KUBERNETES_SERVICE_HOST and KUBERNETES_SERVICE_PORT are not set")
	}
	ca, err := os.ReadFile(filepath.Join(account, "ca.crt"))
	if err != nil {
		return nil, fmt.Errorf("SANDBOX_POD_TEMPLATE needs the service account of the server: %w", err)
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(ca) {
		return nil, errors.New("ca.crt of the service account holds no certificate")
	}
	namespace, _ := at(t.pod, "metadata")["namespace"].(string)
	if namespace == "" {
		own, err := os.ReadFile(filepath.Join(account, "namespace"))
		if err != nil {
			return nil, fmt.Errorf("SANDBOX_POD_TEMPLATE needs the service account of the server: %w", err)
		}
		namespace = strings.TrimSpace(string(own))
	}
	return &Runtime{
		Installation: installation, Image: image, Proxy: proxy, Template: t, base: "https://" + net.JoinHostPort(host, port), account: account, namespace: namespace,
		http: &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{RootCAs: roots}, IdleConnTimeout: time.Minute}},
	}, nil
}

type refused struct {
	status  int
	message string
}

func (r *refused) Error() string { return "Kubernetes: " + r.message }

func status(err error) int {
	if r, ok := errors.AsType[*refused](err); ok {
		return r.status
	}
	return 0
}

func (r *Runtime) call(ctx context.Context, method, kind, name string, in, out any) error {
	ctx, cancel := context.WithTimeout(ctx, longestCall)
	defer cancel()
	token, err := os.ReadFile(filepath.Join(r.account, "token"))
	if err != nil {
		return fmt.Errorf("the token of the service account: %w", err)
	}
	var body io.Reader
	if in != nil {
		raw, err := json.Marshal(in)
		if err != nil {
			return err
		}
		body = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, r.base+"/api/v1/namespaces/"+r.namespace+"/"+kind+name, body)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(string(token)))
	req.Header.Set("Content-Type", "application/json")
	res, err := r.http.Do(req)
	if err != nil {
		return fmt.Errorf("cannot reach Kubernetes: %w", err)
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(res.Body, 64<<20))
	if err != nil {
		return err
	}
	if res.StatusCode >= 300 {
		var said struct{ Message string }
		json.Unmarshal(raw, &said)
		return &refused{res.StatusCode, cmp.Or(said.Message, res.Status)}
	}
	if out == nil {
		return nil
	}
	return json.Unmarshal(raw, out)
}

func (r *Runtime) Create(ctx context.Context, s box.Spec) error {
	if s.Cache != "" && r.Template.claim != nil {
		if err := r.call(ctx, "POST", "persistentvolumeclaims", "", r.named(r.Template.claim, s.Cache), nil); err != nil && status(err) != http.StatusConflict {
			return err
		}
	}
	err := r.call(ctx, "POST", "pods", "", r.pod(s), nil)
	if status(err) == http.StatusConflict {
		return nil
	}
	return err
}

type pod struct {
	Metadata struct {
		Name              string
		DeletionTimestamp string
	}
	Status struct {
		Phase, Reason, Message, PodIP string
		Conditions                    []struct{ Type, Status, Message string }
		ContainerStatuses             []struct {
			Name  string
			State struct {
				Waiting    *struct{ Reason, Message string }
				Terminated *struct {
					Reason   string
					ExitCode int
				}
			}
		}
	}
}

func (r *Runtime) Look(ctx context.Context, name string) (box.Found, error) {
	var p pod
	err := r.call(ctx, "GET", "pods/", name, nil, &p)
	if status(err) == http.StatusNotFound {
		return box.Found{Reason: "its pod does not exist"}, nil
	}
	if err != nil {
		return box.Found{}, err
	}
	return p.state(), nil
}

func (p pod) state() box.Found {
	if p.Metadata.DeletionTimestamp != "" {
		return box.Found{Reason: sentence("its pod is being deleted", p.Status.Reason, p.Status.Message)}
	}
	waiting := ""
	for _, c := range p.Status.ContainerStatuses {
		if c.Name != container {
			continue
		}
		if t := c.State.Terminated; t != nil {
			if t.Reason == "OOMKilled" {
				return box.Found{Reason: "it ran out of memory"}
			}
			return box.Found{Reason: sentence("its container ended with exit code "+strconv.Itoa(t.ExitCode), t.Reason, "")}
		}
		if w := c.State.Waiting; w != nil {
			waiting = sentence("its container waits", w.Reason, w.Message)
		}
	}
	switch p.Status.Phase {
	case "Succeeded", "Failed":
		return box.Found{Reason: sentence("its pod ended", p.Status.Reason, p.Status.Message)}
	case "Running":
		if waiting == "" && p.Status.PodIP != "" {
			return box.Found{State: box.Running, Address: "http://" + net.JoinHostPort(p.Status.PodIP, strconv.Itoa(sandbox.Port))}
		}
	}
	for _, c := range p.Status.Conditions {
		if waiting == "" && c.Status == "False" && c.Message != "" {
			waiting = sentence("its pod waits", "", c.Message)
		}
	}
	return box.Found{State: box.Starting, Reason: cmp.Or(waiting, "its pod is "+cmp.Or(p.Status.Phase, "not scheduled"))}
}

func sentence(what, reason, message string) string {
	for _, more := range []string{reason, message} {
		if more != "" {
			what += ": " + more
		}
	}
	return what
}

func (r *Runtime) List(ctx context.Context) ([]string, error) {
	var all struct{ Items []pod }
	if err := r.call(ctx, "GET", "pods", "?labelSelector="+url.QueryEscape(ownedBy+"="+r.Installation), nil, &all); err != nil {
		return nil, err
	}
	var names []string
	for _, p := range all.Items {
		if p.Metadata.DeletionTimestamp == "" {
			names = append(names, p.Metadata.Name)
		}
	}
	return names, nil
}

func (r *Runtime) remove(ctx context.Context, kind, name string) error {
	err := r.call(ctx, "DELETE", kind+"/", name, object{"gracePeriodSeconds": grace}, nil)
	if status(err) == http.StatusNotFound {
		return nil
	}
	return err
}

func (r *Runtime) Delete(ctx context.Context, name string) error { return r.remove(ctx, "pods", name) }

func (r *Runtime) DropCache(ctx context.Context, name string) error {
	if r.Template.claim == nil {
		return nil
	}
	return r.remove(ctx, "persistentvolumeclaims", name)
}
