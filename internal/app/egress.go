package app

import (
	"context"
	"log/slog"
	"net"
	"os"

	"lumi/internal/egress"
)

func Egress(ctx context.Context, log *slog.Logger) error {
	config, err := egress.ReadConfig(os.Getenv)
	if err != nil {
		return err
	}
	listener, err := net.Listen("tcp", config.Listen)
	if err != nil {
		return err
	}
	return egress.New(config, log).Serve(ctx, listener)
}
