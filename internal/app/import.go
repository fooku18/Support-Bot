package app

import (
	"context"
	"fmt"
	"log/slog"
	"time"

	"lumi/internal/db"
	"lumi/internal/integrations/slacktool"
	"lumi/internal/secretbox"
	"lumi/internal/settings/legacy"
)

func Import(ctx context.Context, c Config, log *slog.Logger, dryRun bool) (string, error) {
	d, err := db.Open(ctx, c.DatabaseURL)
	if err != nil {
		return "", err
	}
	defer d.Close()
	if err := usable(ctx, d, log); err != nil {
		return "", err
	}
	box, err := secretbox.New(c.EncryptionKey)
	if err != nil {
		return "", fmt.Errorf("ENCRYPTION_KEY: %w", err)
	}
	models, err := catalog(c, d, log)
	if err != nil {
		return "", err
	}
	report, err := legacy.Import{
		DB: d, Box: box, Kinds: described(integrations(c, d, models, slacktool.Slack{Log: log})), Offers: lists(models), Now: time.Now, From: c.Old, DryRun: dryRun,
	}.Run(ctx)
	return report.String(), err
}
