package app

import (
	"encoding/json"
	"fmt"
	"io"
	"log/slog"

	"lumi/internal/crash"
	"lumi/internal/redact"
)

func NewLog(out io.Writer) *slog.Logger { return newLog(out, slog.LevelInfo) }

func NewQuietLog(out io.Writer) *slog.Logger { return newLog(out, slog.LevelWarn) }

func newLog(out io.Writer, least slog.Level) *slog.Logger {
	return slog.New(slog.NewJSONHandler(out, &slog.HandlerOptions{Level: least, ReplaceAttr: func(_ []string, a slog.Attr) slog.Attr {
		switch a.Value.Kind() {
		case slog.KindString:
			a.Value = slog.StringValue(redact.Text(a.Value.String()))
		case slog.KindAny:
			if err, ok := a.Value.Any().(error); ok && crash.Of(err) != nil {
				bug := crash.Of(err)
				return slog.Group("", "error", redact.Text(fmt.Sprint(bug.Cause)), "stack", redact.Text(bug.Stack))
			} else if ok {
				a.Value = slog.StringValue(redact.Text(err.Error()))
			} else if raw, err := json.Marshal(a.Value.Any()); err == nil {
				a.Value = slog.AnyValue(json.RawMessage(redact.Text(string(raw))))
			}
		}
		return a
	}}))
}
