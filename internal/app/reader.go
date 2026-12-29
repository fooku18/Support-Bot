package app

import (
	"context"

	"lumi/internal/pagereader"
)

func (c Config) pageReader() *pagereader.Reader {
	if c.ReaderModel == "" {
		return nil
	}
	return &pagereader.Reader{HTTP: httpClient(), Base: c.ReaderURL, Model: c.ReaderModel, Key: c.ReaderKey}
}

func (c Config) watch() func(ctx context.Context, video []byte, mime string) (string, error) {
	if reader := c.pageReader(); reader != nil {
		return reader.Video
	}
	return nil
}
