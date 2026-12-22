package rest

import (
	"context"
	"errors"
	"io"
	"net/http"
)

func Failure(service string, res *http.Response) *Error {
	answer, _ := io.ReadAll(io.LimitReader(res.Body, most))
	return (&Client{Service: service}).failure(res, answer)
}

func Lost(ctx context.Context, service string, err error) error {
	return (&Client{Service: service}).lost(ctx, ctx, err)
}

func Again(ctx context.Context, err error, attempt int) bool {
	limited, ok := errors.AsType[*Error](err)
	return ok && limited.Status == http.StatusTooManyRequests && attempt < attempts && wait(ctx, limited.Wait)
}
