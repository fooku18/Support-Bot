package fakekube

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

const Namespace = "sandboxes"

type Object = map[string]any

type Cluster struct {
	Account string
	URL     string
	mu      sync.Mutex
	token   string
	objects map[string]Object
	Start   func(pod Object) (ip string)
	Stop    func(name string)
	Refuse  func(method, kind string) (status int, message string)
	Seen    []string
	t       testing.TB
}

func New(t testing.TB) *Cluster {
	t.Helper()
	c := &Cluster{t: t, Account: t.TempDir(), objects: map[string]Object{}}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	c.must(err)
	template := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "cluster"}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
		IPAddresses: []net.IP{net.IPv4(127, 0, 0, 1)}, IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign | x509.KeyUsageDigitalSignature}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	c.must(err)
	server := httptest.NewUnstartedServer(http.HandlerFunc(c.serve))
	server.TLS = &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}}}
	server.StartTLS()
	t.Cleanup(server.Close)
	c.URL = server.URL
	c.must(os.WriteFile(filepath.Join(c.Account, "ca.crt"), pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0o600))
	c.must(os.WriteFile(filepath.Join(c.Account, "namespace"), []byte(Namespace), 0o600))
	c.Rotate("first")
	return c
}

func (c *Cluster) must(err error) {
	c.t.Helper()
	if err != nil {
		c.t.Fatal(err)
	}
}

func (c *Cluster) Env(name string) string {
	host, port, _ := net.SplitHostPort(strings.TrimPrefix(c.URL, "https://"))
	return map[string]string{"KUBERNETES_SERVICE_HOST": host, "KUBERNETES_SERVICE_PORT": port}[name]
}

func (c *Cluster) Rotate(token string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.token = token
	c.must(os.WriteFile(filepath.Join(c.Account, "token"), []byte(token+"\n"), 0o600))
}

func (c *Cluster) Object(kind, name string) Object {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.objects[kind+"/"+name]
}

func (c *Cluster) Put(kind string, o Object) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.objects[kind+"/"+c.name(o)] = o
}

func (c *Cluster) SetStatus(name string, status Object) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.objects["pods/"+name]["status"] = status
}

func (c *Cluster) name(o Object) string {
	meta, _ := o["metadata"].(Object)
	name, _ := meta["name"].(string)
	return name
}

func (c *Cluster) serve(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	say := func(status int, message string) {
		w.WriteHeader(status)
		json.NewEncoder(w).Encode(Object{"kind": "Status", "apiVersion": "v1", "status": "Failure", "message": message, "code": status})
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if r.Header.Get("Authorization") != "Bearer "+c.token {
		say(http.StatusUnauthorized, "Unauthorized")
		return
	}
	path, ours := strings.CutPrefix(r.URL.Path, "/api/v1/namespaces/"+Namespace+"/")
	kind, name, _ := strings.Cut(path, "/")
	if !ours || kind != "pods" && kind != "persistentvolumeclaims" {
		say(http.StatusForbidden, "User \"system:serviceaccount:"+Namespace+":lumi\" cannot use "+r.URL.Path)
		return
	}
	c.Seen = append(c.Seen, r.Method+" "+path)
	if c.Refuse != nil {
		if status, message := c.Refuse(r.Method, kind); status != 0 {
			say(status, message)
			return
		}
	}
	found := c.objects[kind+"/"+name]
	switch {
	case r.Method == "POST" && name == "":
		c.create(w, r, kind, say)
	case r.Method == "GET" && name == "":
		c.list(w, r, kind)
	case found == nil:
		say(http.StatusNotFound, fmt.Sprintf("%s %q not found", kind, name))
	case r.Method == "GET":
		json.NewEncoder(w).Encode(found)
	case r.Method == "DELETE":
		if kind == "pods" && c.Stop != nil {
			c.Stop(name)
		}
		delete(c.objects, kind+"/"+name)
		json.NewEncoder(w).Encode(found)
	default:
		say(http.StatusMethodNotAllowed, "the server does not allow this method on the requested resource")
	}
}

func (c *Cluster) create(w http.ResponseWriter, r *http.Request, kind string, say func(int, string)) {
	var o Object
	if err := json.NewDecoder(r.Body).Decode(&o); err != nil {
		say(http.StatusBadRequest, err.Error())
		return
	}
	name := c.name(o)
	want := map[string]string{"pods": "Pod", "persistentvolumeclaims": "PersistentVolumeClaim"}[kind]
	if o["kind"] != want || o["apiVersion"] != "v1" || name == "" || len(name) > 253 {
		say(http.StatusUnprocessableEntity, fmt.Sprintf("%s %q is invalid", want, name))
		return
	}
	if c.objects[kind+"/"+name] != nil {
		say(http.StatusConflict, fmt.Sprintf("%s %q already exists", kind, name))
		return
	}
	c.objects[kind+"/"+name] = o
	if kind == "pods" {
		o["status"] = Object{"phase": "Pending"}
		if c.Start != nil {
			o["status"] = Object{"phase": "Running", "podIP": c.Start(o), "containerStatuses": []any{Object{"name": "sandbox", "state": Object{"running": Object{}}}}}
		}
	}
	w.WriteHeader(http.StatusCreated)
	json.NewEncoder(w).Encode(o)
}

func (c *Cluster) list(w http.ResponseWriter, r *http.Request, kind string) {
	items := []any{}
	for key, o := range c.objects {
		if !strings.HasPrefix(key, kind+"/") {
			continue
		}
		meta, _ := o["metadata"].(Object)
		labels, _ := meta["labels"].(Object)
		fits := true
		for want := range strings.SplitSeq(r.URL.Query().Get("labelSelector"), ",") {
			label, value, given := strings.Cut(want, "=")
			fits = fits && (!given || labels[label] == value)
		}
		if fits {
			items = append(items, o)
		}
	}
	json.NewEncoder(w).Encode(Object{"kind": "List", "apiVersion": "v1", "items": items})
}
