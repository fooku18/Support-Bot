package chaos

import (
	"hash/fnv"
	"math/rand/v2"
	"sync"
)

type Dice struct {
	seed  uint64
	mu    sync.Mutex
	rolls map[string]uint64
}

func NewDice(seed uint64) *Dice { return &Dice{seed: seed, rolls: map[string]uint64{}} }

func (d *Dice) Roll(what string) *rand.Rand {
	d.mu.Lock()
	d.rolls[what]++
	n := d.rolls[what]
	d.mu.Unlock()
	name := fnv.New64a()
	name.Write([]byte(what))
	return rand.New(rand.NewPCG(d.seed, name.Sum64()+n*0x9e3779b97f4a7c15))
}
