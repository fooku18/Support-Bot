package box

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
)

type Spec struct {
	Name  string
	Key   string
	Cache string
}

func (s Spec) KeyHash() string {
	sum := sha256.Sum256([]byte(s.Key))
	return hex.EncodeToString(sum[:])
}

type State int

const (
	Gone State = iota
	Starting
	Running
)

type Found struct {
	State   State
	Address string
	Reason  string
}

type Runtime interface {
	Create(ctx context.Context, s Spec) error
	Look(ctx context.Context, name string) (Found, error)
	List(ctx context.Context) ([]string, error)
	Delete(ctx context.Context, name string) error
	DropCache(ctx context.Context, name string) error
}
