package app

import (
	"context"
	"log/slog"
	"os"
	"time"

	"lumi/internal/db"
)

func endIfSilent(d *db.DB, log *slog.Logger) {
	for {
		if d.Silent(context.Background()) {
			log.Error("the database does not answer; the process ends without waiting for its writes and has to be started again")
			os.Exit(1)
		}
		time.Sleep(time.Second)
	}
}
