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

func composer(c Config, d *db.DB, guard *access.Guard, store *settings.Store, models *llm.Catalog, log *slog.Logger) *request.Composer {
	out := &request.Composer{DB: d, Guard: guard, Settings: store, Models: models, People: slackapi.NewPeople(time.Now), Now: time.Now, Log: log}
	if c.ReaderModel != "" {
		out.Watch = (&pagereader.Reader{HTTP: httpClient(), Base: c.ReaderURL, Model: c.ReaderModel, Key: c.ReaderKey}).Video
	}
	return out
}
