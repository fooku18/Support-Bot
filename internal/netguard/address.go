package netguard

import (
	"fmt"
	"net/netip"
	"regexp"
	"slices"
	"strings"
	"unicode"
)

type kind int

const (
	forbidden kind = iota
	private
	public
)

var (
	metadata = prefixes("100.100.100.200/32", "168.63.129.16/32", "fd00:ec2::/32", "fd00:42::/32", "fd00:c1::/32", "fd00:a9fe::/32", "fd20:ce::/32")
	ownUse   = prefixes("10.0.0.0/8", "100.64.0.0/10", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7")
	reserved = prefixes(
		"0.0.0.0/8", "127.0.0.0/8", "169.254.0.0/16", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "198.18.0.0/15",
		"198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/3",
		"2001::/23", "2001:db8::/32", "2002::/16", "3fff::/20",
	)
	global6 = netip.MustParsePrefix("2000::/3")
	nat64   = netip.MustParsePrefix("64:ff9b::/96")
)

func prefixes(list ...string) []netip.Prefix {
	var out []netip.Prefix
	for _, p := range list {
		out = append(out, netip.MustParsePrefix(p))
	}
	return out
}

func within(networks []netip.Prefix, a netip.Addr) bool {
	return slices.ContainsFunc(networks, func(p netip.Prefix) bool { return p.Contains(a) })
}

func classify(a netip.Addr) kind {
	a = plain(a)
	switch {
	case !a.IsValid() || a.Zone() != "" || within(metadata, a):
		return forbidden
	case within(ownUse, a):
		return private
	case within(reserved, a) || a.Is6() && !global6.Contains(a):
		return forbidden
	}
	return public
}

func plain(a netip.Addr) netip.Addr {
	a = a.Unmap()
	if nat64.Contains(a) {
		all := a.As16()
		return netip.AddrFrom4([4]byte(all[12:]))
	}
	return a
}

var (
	name   = regexp.MustCompile(`^(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?\.)*[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$`)
	number = regexp.MustCompile(`(?:^|\.)(?:[0-9]+|0x[0-9a-f]*)$`)
	local  = regexp.MustCompile(`^[^.]*$|\.(?:localhost|local|internal|intranet|localdomain|svc|lan|home|corp|arpa)$`)
)

func Local(host string) bool { return local.MatchString(host) }

func Name(given string) (string, bool) {
	host := strings.TrimSuffix(strings.ToLower(given), ".")
	foreign := strings.ContainsFunc(given, func(r rune) bool { return r > unicode.MaxASCII })
	return host, !foreign && len(host) <= 253 && name.MatchString(host) && !number.MatchString(host)
}

type Destinations struct {
	networks []netip.Prefix
	hosts    []string
}

func ParseDestinations(list string) (Destinations, error) {
	var d Destinations
	for i, entry := range Entries(list) {
		if network, err := parseNetwork(entry); err == nil {
			d.networks = append(d.networks, network)
			continue
		}
		suffix, wild := strings.CutPrefix(entry, "*.")
		host, ok := Name(suffix)
		if !ok {
			return d, fmt.Errorf("entry %d is neither an address range such as 203.0.113.0/24 nor a host name such as files.example.com or *.example.com", i+1)
		}
		if wild {
			host = "." + host
		}
		d.hosts = append(d.hosts, host)
	}
	return d, nil
}

func Entries(list string) []string {
	return strings.FieldsFunc(list, func(r rune) bool { return strings.ContainsRune(", \t\r\n", r) })
}

func parseNetwork(entry string) (netip.Prefix, error) {
	if a, err := netip.ParseAddr(entry); err == nil {
		return a.Unmap().Prefix(a.Unmap().BitLen())
	}
	p, err := netip.ParsePrefix(entry)
	if err == nil && p.Addr().Is4In6() {
		return p, fmt.Errorf("%s: write the range as IPv4", entry)
	}
	return p.Masked(), err
}

func (d Destinations) Host(name string) bool {
	return slices.ContainsFunc(d.hosts, func(h string) bool {
		return h == name || strings.HasPrefix(h, ".") && strings.HasSuffix(name, h)
	})
}

func (d Destinations) address(a netip.Addr) bool {
	return within(d.networks, a.Unmap()) || within(d.networks, plain(a))
}
