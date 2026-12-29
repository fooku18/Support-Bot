package mcp

import (
	"context"
	"errors"
	"net/http/httptrace"
	"sync/atomic"
)

type unsent struct{ error }

func (u unsent) Unwrap() error { return u.error }

func Unsent(err error) bool {
	_, ok := errors.AsType[unsent](err)
	return ok
}

func watched(ctx context.Context) (context.Context, *atomic.Bool) {
	var connected atomic.Bool
	return httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{GotConn: func(httptrace.GotConnInfo) { connected.Store(true) }}), &connected
}
