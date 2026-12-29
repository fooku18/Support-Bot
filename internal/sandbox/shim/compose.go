package shim

import (
	"encoding/json"
	"fmt"
	"maps"
	"net"
	"slices"
	"strconv"
	"strings"
)

type object = map[string]any

type Setting struct {
	Env    map[string]string
	Shared string
}

func entries(v any) (out []string) {
	switch v := v.(type) {
	case []any:
		for _, one := range v {
			out = append(out, fmt.Sprint(one))
		}
	case object:
		for _, name := range slices.Sorted(maps.Keys(v)) {
			out = append(out, fmt.Sprintf("%s=%v", name, v[name]))
		}
	}
	return out
}

func mapping(v any) object {
	if m, ok := v.(object); ok && m != nil {
		return m
	}
	m := object{}
	for _, one := range entries(v) {
		if name, value, given := strings.Cut(one, "="); given {
			m[name] = value
		} else {
			m[name] = nil
		}
	}
	return m
}

func text(v any) string {
	s, _ := v.(string)
	return s
}

func namesOf(service string, s object) []string {
	out := []string{service}
	for _, name := range []string{text(s["container_name"]), text(s["hostname"])} {
		if name != "" {
			out = append(out, name)
		}
	}
	for _, n := range mapping(s["networks"]) {
		if n, ok := n.(object); ok {
			out = append(out, entries(n["aliases"])...)
		}
	}
	return out
}

func joinSandbox(config object, set Setting) {
	services := mapping(config["services"])
	names := map[string][]string{}
	var all []string
	for name, s := range services {
		names[name] = namesOf(name, mapping(s))
		all = append(all, names[name]...)
	}
	slices.Sort(all)
	all = slices.Compact(all)
	for name, one := range services {
		s := mapping(one)
		services[name] = s
		hosts := entries(s["extra_hosts"])
		known := map[string]bool{}
		for _, h := range hosts {
			host, _, _ := strings.Cut(strings.Replace(h, ":", "=", 1), "=")
			known[host] = true
		}
		others := slices.Clone(all)
		for _, link := range append(entries(s["links"]), entries(s["external_links"])...) {
			_, alias, _ := strings.Cut(link, ":")
			others = append(others, alias)
		}
		for _, other := range others {
			if other != "" && !known[other] {
				hosts, known[other] = append(hosts, other+"=127.0.0.1"), true
			}
		}
		s["extra_hosts"] = hosts
		for _, key := range []string{"networks", "ports", "links", "external_links", "mac_address"} {
			delete(s, key)
		}
		if text(s["network_mode"]) != "none" {
			s["network_mode"] = "host"
		}
		s["environment"] = set.fill(mapping(s["environment"]), all)
		if build, ok := s["build"].(object); ok {
			build["network"] = "host"
			build["args"] = set.fill(mapping(build["args"]), all)
		}
		if set.Shared != "" {
			volumes, _ := s["volumes"].([]any)
			s["volumes"] = append(volumes, object{"type": "bind", "source": set.Shared, "target": set.Shared, "read_only": true})
		}
	}
	config["services"] = services
	delete(config, "networks")
}

func (set Setting) fill(env object, hosts []string) object {
	literal := func(value string) string { return strings.ReplaceAll(value, "$", "$$") }
	lists := []string{text(env["NO_PROXY"]), text(env["no_proxy"]), literal(set.Env["NO_PROXY"]), literal(set.Env["no_proxy"]), "localhost,127.0.0.1,::1"}
	for name, value := range set.Env {
		if _, given := env[name]; !given {
			env[name] = literal(value)
		}
	}
	var direct []string
	for _, host := range strings.FieldsFunc(strings.Join(append(lists, hosts...), ","), func(r rune) bool { return r == ',' || r == ' ' }) {
		if !slices.Contains(direct, host) {
			direct = append(direct, host)
		}
	}
	env["NO_PROXY"], env["no_proxy"] = strings.Join(direct, ","), strings.Join(direct, ",")
	return env
}

type listener struct {
	service   string
	state     string
	ports     []int
	published map[int]string
}

func declared(config object, active []string) (out []listener) {
	services := mapping(config["services"])
	for _, name := range slices.Sorted(maps.Keys(services)) {
		if !slices.Contains(active, name) {
			continue
		}
		s := mapping(services[name])
		l := listener{service: name, published: map[int]string{}}
		ports, _ := s["ports"].([]any)
		for _, p := range ports {
			p := mapping(p)
			target, err := strconv.Atoi(strings.TrimSuffix(fmt.Sprint(p["target"]), ".0"))
			if err != nil {
				continue
			}
			l.ports = append(l.ports, target)
			if public := text(p["published"]); public != "" && public != strconv.Itoa(target) {
				l.published[target] = public
			}
		}
		for _, e := range entries(s["expose"]) {
			if port, err := strconv.Atoi(strings.TrimSuffix(e, "/tcp")); err == nil {
				l.ports = append(l.ports, port)
			}
		}
		out = append(out, l)
	}
	return out
}

type container struct {
	State struct {
		Status   string
		ExitCode int
	}
	Config struct {
		Labels       map[string]string
		ExposedPorts map[string]any
	}
}

func running(raw []byte, before []listener) ([]listener, error) {
	var all []container
	if err := json.Unmarshal(raw, &all); err != nil {
		return nil, err
	}
	var out []listener
	for _, c := range all {
		l := listener{service: c.Config.Labels["com.docker.compose.service"], state: c.State.Status}
		if c.State.Status == "exited" {
			l.state = fmt.Sprintf("exited with code %d", c.State.ExitCode)
		}
		for port := range c.Config.ExposedPorts {
			if n, err := strconv.Atoi(strings.TrimSuffix(port, "/tcp")); err == nil {
				l.ports = append(l.ports, n)
			}
		}
		if i := slices.IndexFunc(before, func(b listener) bool { return b.service == l.service }); i >= 0 {
			l.published = before[i].published
			l.ports = append(l.ports, before[i].ports...)
		}
		out = append(out, l)
	}
	slices.SortFunc(out, func(a, b listener) int { return strings.Compare(a.service, b.service) })
	return out, nil
}

func report(all []listener) string {
	var b strings.Builder
	b.WriteString("Services (each listens on its own port in the sandbox, not on the one it publishes):\n")
	holders := map[int][]string{}
	for _, l := range all {
		slices.Sort(l.ports)
		l.ports = slices.Compact(l.ports)
		var ports []string
		for _, p := range l.ports {
			text := strconv.Itoa(p)
			if public := l.published[p]; public != "" {
				text += " (published as " + public + ")"
			}
			ports = append(ports, text)
			if !strings.HasPrefix(l.state, "exited with code 0") {
				holders[p] = append(holders[p], l.service)
			}
		}
		line := "- " + l.service
		if l.state != "" {
			line += ", " + l.state
		}
		if len(ports) > 0 {
			line += ": port " + strings.Join(ports, ", ")
		}
		b.WriteString(line + "\n")
	}
	for _, p := range slices.Sorted(maps.Keys(holders)) {
		if len(holders[p]) > 1 {
			fmt.Fprintf(&b, "PORT CONFLICT: %s all listen on %d. Change it through their own environment (APP_PORT, VITE_* URLs), not in their code.\n", strings.Join(holders[p], ", "), p)
		}
	}
	return b.String()
}

func taken(all []listener) (out []string) {
	for _, l := range all {
		for _, p := range l.ports {
			conn, err := net.Dial("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(p)))
			if err == nil {
				conn.Close()
				out = append(out, fmt.Sprintf("PORT CONFLICT: something else in the sandbox listens on %d already, which %s wants.", p, l.service))
			}
		}
	}
	return out
}
