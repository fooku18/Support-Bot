package app

import (
	"encoding/json"
	"io"
	"log/slog"

	"lumi/internal/redact"
)

func NewLog(out io.Writer) *slog.Logger {
	return slog.New(slog.NewJSONHandler(out, &slog.HandlerOptions{ReplaceAttr: func(_ []string, a slog.Attr) slog.Attr {
		switch a.Value.Kind() {
		case slog.KindString:
			a.Value = slog.StringValue(redact.Text(a.Value.String()))
		case slog.KindAny:
			if err, ok := a.Value.Any().(error); ok {
				a.Value = slog.StringValue(redact.Text(err.Error()))
			} else if raw, err := json.Marshal(a.Value.Any()); err == nil {
				a.Value = slog.AnyValue(json.RawMessage(redact.Text(string(raw))))
			}
		}
		return a
	}}))
}
