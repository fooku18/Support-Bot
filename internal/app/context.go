package app

import (
	"log/slog"
	"time"

	"lumi/internal/access"
	"lumi/internal/db"
	"lumi/internal/llm"
	"lumi/internal/pagereader"
	"lumi/internal/request"
	"lumi/internal/settings"
	"lumi/internal/slackapi"
)

func composer(c Config, d *db.DB, guard *access.Guard, store *settings.Store, models *llm.Catalog, people *slackapi.People, log *slog.Logger) *request.Composer {
	out := &request.Composer{DB: d, Guard: guard, Settings: store, Models: models, People: people, Now: time.Now, Log: log}
	if reader := c.pageReader(); reader != nil {
		out.Watch = reader.Video
	}
	return out
}

func (c Config) pageReader() *pagereader.Reader {
	if c.ReaderModel == "" {
		return nil
	}
	return &pagereader.Reader{HTTP: httpClient(), Base: c.ReaderURL, Model: c.ReaderModel, Key: c.ReaderKey}
}
