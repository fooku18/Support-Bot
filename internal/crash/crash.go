package crash

import (
	"errors"
	"runtime/debug"
	"sync"
)

type Error struct {
	Cause any
	Stack string
}

func (e *Error) Error() string {
	return "the bot crashed here; this is a bug, so the same will happen again"
}

func Of(err error) *Error {
	e, _ := errors.AsType[*Error](err)
	return e
}

func Safely[T any](do func() (T, error)) (out T, err error) {
	defer func() {
		if cause := recover(); cause != nil {
			err = caught(cause)
		}
	}()
	return do()
}

func Guard(do func() error) error {
	_, err := Safely(func() (struct{}, error) { return struct{}{}, do() })
	return err
}

func caught(cause any) *Error {
	if e, ok := cause.(*Error); ok {
		return e
	}
	return &Error{cause, string(debug.Stack())}
}

type Group struct {
	wait  sync.WaitGroup
	mu    sync.Mutex
	first *Error
}

func (g *Group) Go(do func()) {
	g.wait.Go(func() {
		err := Of(Guard(func() error { do(); return nil }))
		g.mu.Lock()
		defer g.mu.Unlock()
		if g.first == nil {
			g.first = err
		}
	})
}

func (g *Group) Wait() {
	g.wait.Wait()
	if g.first != nil {
		panic(g.first)
	}
}
