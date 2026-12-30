package llm

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"sync"
)

const markLength = 12

var ownKey = sync.OnceValue(func() []byte {
	key := make([]byte, sha256.Size)
	rand.Read(key)
	return key
})

type Sent struct {
	Tools, System, Choice string
	trail                 []string
}

func mark(parts ...[]byte) string {
	whole := hmac.New(sha256.New, ownKey())
	for _, p := range parts {
		one := sha256.Sum256(p)
		whole.Write(one[:])
	}
	return hex.EncodeToString(whole.Sum(nil))[:markLength]
}

func (s *Sent) follow(parts ...[]byte) {
	if n := len(s.trail); n > 0 {
		parts = append(parts, []byte(s.trail[n-1]))
	}
	s.trail = append(s.trail, mark(parts...))
}

func (s Sent) Messages() string { return s.trail[len(s.trail)-1] }

func (s Sent) Known() bool { return len(s.trail) > 0 }

func (s Sent) Extends(before Sent) bool {
	n := len(before.trail)
	return s.Tools == before.Tools && s.System == before.System && s.Choice == before.Choice && len(s.trail) >= n && s.trail[n-1] == before.trail[n-1]
}
