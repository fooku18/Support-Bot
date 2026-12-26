package rest

import (
	"context"
	"errors"
	"io"
	"net/http"
)

func Failure(service string, res *http.Response) *Error {
	answer, _ := io.ReadAll(io.LimitReader(res.Body, most))
	return &Error{Service: service, Status: res.StatusCode, Says: saying(answer), Wait: pause(res.Header)}
}

func Lost(ctx context.Context, service string, err error) error {
	return (&Client{Service: service}).lost(ctx, ctx, "could not be reached", err)
}

func Again(ctx context.Context, err error, attempt int) bool {
	limited, ok := errors.AsType[*Error](err)
	return ok && limited.Status == http.StatusTooManyRequests && attempt < attempts && wait(ctx, limited.Wait)
}
