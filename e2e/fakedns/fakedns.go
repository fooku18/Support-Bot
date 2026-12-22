package fakedns

import (
	"context"
	"encoding/binary"
	"net"
	"net/netip"
	"slices"
	"strings"
	"sync"
)

const (
	typeA    = 1
	typeAAAA = 28
)

type Server struct {
	mu      sync.Mutex
	conn    net.PacketConn
	answers map[string][][]netip.Addr
	asked   []string
	silent  bool
}

func Start() (*Server, error) {
	conn, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	s := &Server{conn: conn, answers: map[string][][]netip.Addr{}}
	go s.serve()
	return s, nil
}

func (s *Server) Close() { s.conn.Close() }

func (s *Server) Point(name string, addresses ...string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var list []netip.Addr
	for _, a := range addresses {
		list = append(list, netip.MustParseAddr(a))
	}
	s.answers[name] = append(s.answers[name], list)
}

func (s *Server) Silence() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.silent = true
}

func (s *Server) Asked() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(s.asked)
}

func (s *Server) Resolver() *net.Resolver {
	return &net.Resolver{PreferGo: true, Dial: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return new(net.Dialer).DialContext(ctx, "udp", s.conn.LocalAddr().String())
	}}
}

func (s *Server) serve() {
	packet := make([]byte, 1500)
	for {
		n, from, err := s.conn.ReadFrom(packet)
		if err != nil {
			return
		}
		if reply := s.reply(packet[:n]); reply != nil {
			s.conn.WriteTo(reply, from)
		}
	}
}

func (s *Server) reply(query []byte) []byte {
	name, end := question(query)
	if end == 0 {
		return nil
	}
	kind := binary.BigEndian.Uint16(query[end:])
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.silent {
		return nil
	}
	rounds, known := s.answers[name]
	if kind == typeA {
		s.asked = append(s.asked, name)
	}
	var records []byte
	count := 0
	if known {
		for _, a := range rounds[0] {
			if raw := a.AsSlice(); a.Is4() == (kind == typeA) && (kind == typeA || kind == typeAAAA) {
				records = append(records, 0xc0, 12)
				records = binary.BigEndian.AppendUint16(records, kind)
				records = append(records, 0, 1, 0, 0, 0, 0)
				records = binary.BigEndian.AppendUint16(records, uint16(len(raw)))
				records = append(records, raw...)
				count++
			}
		}
		if kind == typeA && len(rounds) > 1 {
			s.answers[name] = rounds[1:]
		}
	}
	flags := uint16(0x8180)
	if !known {
		flags |= 3
	}
	out := append([]byte{}, query[:2]...)
	for _, field := range []uint16{flags, 1, uint16(count), 0, 0} {
		out = binary.BigEndian.AppendUint16(out, field)
	}
	return append(append(out, query[12:end+4]...), records...)
}

func question(query []byte) (name string, end int) {
	var labels []string
	for at := 12; at < len(query); {
		size := int(query[at])
		at++
		if size == 0 && at+4 <= len(query) {
			return strings.ToLower(strings.Join(labels, ".")), at
		}
		if size == 0 || at+size > len(query) {
			break
		}
		labels = append(labels, string(query[at:at+size]))
		at += size
	}
	return "", 0
}
