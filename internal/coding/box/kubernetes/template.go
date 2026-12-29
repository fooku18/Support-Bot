package kubernetes

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"slices"

	"go.yaml.in/yaml/v3"

	"lumi/internal/coding/box"
	"lumi/internal/sandbox"
)

type object = map[string]any

const (
	marked    = "support-agent/sandbox"
	ownedBy   = "support-agent/sandbox-owner"
	container = "sandbox"
	workspace = "workspace"
	cache     = "cache"
)

type Template struct {
	pod, claim object
}

func at(o object, path ...string) object {
	for _, key := range path {
		o, _ = o[key].(object)
	}
	return o
}

func each(v any) (out []object) {
	all, _ := v.([]any)
	for _, one := range all {
		if o, ok := one.(object); ok {
			out = append(out, o)
		}
	}
	return out
}

func Parse(text []byte) (Template, error) {
	var t Template
	for documents := yaml.NewDecoder(bytes.NewReader(text)); ; {
		var one object
		err := documents.Decode(&one)
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return t, fmt.Errorf("it is not valid YAML: %w", err)
		}
		switch {
		case one == nil:
		case one["apiVersion"] == "v1" && one["kind"] == "Pod" && t.pod == nil:
			t.pod = one
		case one["apiVersion"] == "v1" && one["kind"] == "PersistentVolumeClaim" && t.claim == nil:
			t.claim = one
		default:
			return t, fmt.Errorf("it holds %v %v; one Pod is needed, and one PersistentVolumeClaim for package caches is allowed", one["apiVersion"], one["kind"])
		}
	}
	if t.pod == nil {
		return t, errors.New("it holds no Pod")
	}
	if t.claim != nil && at(t.claim, "spec") == nil {
		return t, errors.New("the PersistentVolumeClaim has no spec")
	}
	return t, t.check()
}

func (t Template) check() error {
	spec := at(t.pod, "spec")
	for _, key := range []string{"hostNetwork", "hostPID", "hostIPC"} {
		if value, set := spec[key]; set && value != false {
			return fmt.Errorf("the pod must not set %s", key)
		}
	}
	if name, _ := spec["runtimeClassName"].(string); name == "" {
		return errors.New("the pod needs a runtimeClassName, such as gvisor: the default runtime does not hold back hostile code")
	}
	if value, set := spec["automountServiceAccountToken"]; set && value != false {
		return errors.New("the pod must not mount a service account token")
	}
	all := slices.Concat(each(spec["initContainers"]), each(spec["containers"]), each(spec["ephemeralContainers"]))
	for _, c := range all {
		if value, set := at(c, "securityContext")["privileged"]; set && value != false {
			return fmt.Errorf("the container %v must not be privileged", c["name"])
		}
	}
	if !slices.ContainsFunc(each(spec["containers"]), func(c object) bool { return c["name"] == container }) {
		return fmt.Errorf("the pod needs a container named %s", container)
	}
	found := false
	for _, v := range each(spec["volumes"]) {
		if v["hostPath"] != nil {
			return fmt.Errorf("the volume %v must not be a path of the host", v["name"])
		}
		for _, source := range each(at(v, "projected")["sources"]) {
			if source["serviceAccountToken"] != nil {
				return fmt.Errorf("the volume %v must not hold a service account token", v["name"])
			}
		}
		if v["name"] == cache {
			return errors.New("the name cache is taken: package caches come from a PersistentVolumeClaim in this file")
		}
		if v["name"] == workspace {
			found = true
			if v["persistentVolumeClaim"] != nil {
				return errors.New("the volume workspace must not be a persistentVolumeClaim, because all sandboxes would share it; use ephemeral.volumeClaimTemplate")
			}
		}
	}
	if !found {
		return errors.New("the pod needs a volume named workspace, best with ephemeral.volumeClaimTemplate")
	}
	return nil
}

func copied(o object) object {
	raw, _ := json.Marshal(o)
	var out object
	json.Unmarshal(raw, &out)
	return out
}

func (r *Runtime) named(template object, name string) object {
	out := copied(template)
	meta := at(out, "metadata")
	if meta == nil {
		meta = object{}
	}
	labels := at(meta, "labels")
	if labels == nil {
		labels = object{}
	}
	labels[marked], labels[ownedBy] = "true", r.Installation
	delete(meta, "generateName")
	meta["name"], meta["namespace"], meta["labels"] = name, r.namespace, labels
	out["metadata"] = meta
	return out
}

func (r *Runtime) pod(s box.Spec) object {
	pod := r.named(r.Template.pod, s.Name)
	spec := at(pod, "spec")
	spec["automountServiceAccountToken"], spec["enableServiceLinks"], spec["restartPolicy"] = false, false, "Never"
	env := []any{object{"name": sandbox.KeyHash, "value": s.KeyHash()}}
	if r.Proxy != "" {
		for _, name := range []string{"HTTP_PROXY", "HTTPS_PROXY"} {
			env = append(env, object{"name": name, "value": r.Proxy})
		}
		env = append(env, object{"name": "NO_PROXY", "value": "localhost,127.0.0.1,::1"})
	}
	cached := s.Cache != "" && r.Template.claim != nil
	for _, c := range each(spec["containers"]) {
		if c["name"] != container {
			continue
		}
		c["image"] = r.Image
		given, _ := c["env"].([]any)
		c["env"] = append(env, slices.DeleteFunc(given, func(one any) bool { o, _ := one.(object); return o["name"] == sandbox.KeyHash })...)
		mounts, _ := c["volumeMounts"].([]any)
		if cached {
			c["volumeMounts"] = append(mounts, object{"name": cache, "mountPath": sandbox.Cache})
		}
	}
	if cached {
		volumes, _ := spec["volumes"].([]any)
		spec["volumes"] = append(volumes, object{"name": cache, "persistentVolumeClaim": object{"claimName": s.Cache}})
	}
	return pod
}
