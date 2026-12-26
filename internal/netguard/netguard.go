package netguard

import (
	"cmp"
	"context"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"slices"
	"strconv"
	"time"
)

const (
	Patience      = 10 * time.Second
	mostAddresses = 8
)

type Resolver interface {
	LookupNetIP(ctx context.Context, network, host string) ([]netip.Addr, error)
}

type Dialer struct {
	Internal bool
	Refused  Destinations
	Ports    []uint16
	Within   time.Duration
	Resolver Resolver
	Connect  func(ctx context.Context, network, address string) (net.Conn, error)
}

func Outside(refused Destinations) *Dialer {
	return &Dialer{Refused: refused, Ports: []uint16{80, 443}}
}

type Reason string

const (
	NotAHost    Reason = "is not a host name"
	OtherPort   Reason = "can be reached on ports 80 and 443 only"
	Excluded    Reason = "is an internal destination"
	Private     Reason = "points to an address in a private network"
	Forbidden   Reason = "points to an address that nothing may connect to"
	Unresolved  Reason = "does not resolve"
	Unreachable Reason = "is unreachable"
	Slow        Reason = "did not answer in time"
)

type Error struct {
	Host   string
	Reason Reason
}

func (e *Error) Error() string { return e.Host + " " + string(e.Reason) }

func (d *Dialer) Transport() *http.Transport {
	return &http.Transport{
		DialContext:           d.DialContext,
		ForceAttemptHTTP2:     true,
		HTTP2:                 &http.HTTP2Config{SendPingTimeout: 15 * time.Second},
		TLSHandshakeTimeout:   Patience,
		ResponseHeaderTimeout: time.Minute,
		IdleConnTimeout:       90 * time.Second,
		MaxIdleConnsPerHost:   8,
	}
}

func (d *Dialer) DialContext(ctx context.Context, _, address string) (net.Conn, error) {
	given, service, err := net.SplitHostPort(address)
	if err != nil {
		return nil, &Error{address, NotAHost}
	}
	port, err := strconv.ParseUint(service, 10, 16)
	if err != nil || d.Ports != nil && !slices.Contains(d.Ports, uint16(port)) {
		return nil, &Error{given, OtherPort}
	}
	within, cancel := context.WithTimeout(ctx, cmp.Or(d.Within, Patience))
	defer cancel()
	host, checked, err := d.addresses(within, given)
	if err == nil {
		var conn net.Conn
		if conn, err = d.first(within, checked, uint16(port)); err == nil {
			return conn, nil
		}
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if own := (*Error)(nil); errors.As(err, &own) {
		return nil, own
	}
	if late(err) || within.Err() != nil {
		return nil, &Error{host, Slow}
	}
	return nil, &Error{host, Unreachable}
}

func (d *Dialer) addresses(ctx context.Context, given string) (string, []netip.Addr, error) {
	if literal, err := netip.ParseAddr(given); err == nil {
		return given, []netip.Addr{literal}, d.check(given, literal)
	}
	host, ok := Name(given)
	if !ok {
		return given, nil, &Error{given, NotAHost}
	}
	if d.Refused.Host(host) {
		return host, nil, &Error{host, Excluded}
	}
	if !d.Internal && Local(host) {
		return host, nil, &Error{host, Private}
	}
	absolute := host + "."
	if d.Internal {
		absolute = host
	}
	found, err := d.resolver().LookupNetIP(ctx, "ip", absolute)
	if err != nil && late(err) {
		return host, nil, err
	}
	if err != nil || len(found) == 0 {
		return host, nil, &Error{host, Unresolved}
	}
	for _, a := range found {
		if err := d.check(host, a); err != nil {
			return host, nil, err
		}
	}
	return host, found[:min(len(found), mostAddresses)], nil
}

func (d *Dialer) check(host string, a netip.Addr) error {
	switch kind := classify(a); {
	case d.Refused.address(a):
		return &Error{host, Excluded}
	case kind == private && !d.Internal:
		return &Error{host, Private}
	case kind == forbidden:
		return &Error{host, Forbidden}
	}
	return nil
}

func (d *Dialer) first(ctx context.Context, checked []netip.Addr, port uint16) (net.Conn, error) {
	var failures []error
	for i, a := range checked {
		deadline, _ := ctx.Deadline()
		attempt, cancel := context.WithTimeout(ctx, time.Until(deadline)/time.Duration(len(checked)-i))
		conn, err := d.connect(attempt, "tcp", netip.AddrPortFrom(a.Unmap(), port).String())
		cancel()
		if err == nil {
			return conn, nil
		}
		failures = append(failures, err)
	}
	return nil, errors.Join(failures...)
}

func (d *Dialer) connect(ctx context.Context, network, address string) (net.Conn, error) {
	if d.Connect != nil {
		return d.Connect(ctx, network, address)
	}
	return new(net.Dialer).DialContext(ctx, network, address)
}

func (d *Dialer) resolver() Resolver {
	if d.Resolver != nil {
		return d.Resolver
	}
	return net.DefaultResolver
}

func late(err error) bool {
	var timed interface{ Timeout() bool }
	return errors.Is(err, context.DeadlineExceeded) || errors.As(err, &timed) && timed.Timeout()
}
