package coding

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"time"

	"lumi/internal/llm"
	"lumi/internal/sandbox"
	"lumi/internal/tool"
)

type pageInput struct {
	URL    string `json:"url"`
	Width  int    `json:"width"`
	Height int    `json:"height"`
}

func console(errors []string) string {
	if len(errors) == 0 {
		return "No console errors."
	}
	return "Console errors:\n- " + strings.Join(errors, "\n- ")
}

func (s *Service) screenshot(ctx context.Context, r tool.Request, one *session, in pageInput) (tool.Result, error) {
	page := sandbox.Page{Call: commandID(r), URL: in.URL, Width: orDefault(in.Width, 1280), Height: orDefault(in.Height, 800)}
	shot, err := sandbox.CallFor[sandbox.Media](ctx, one.client, "screenshot", page, 2*time.Minute)
	if err != nil {
		return tool.Result{}, one.lost(err)
	}
	data, err := one.client.Media(ctx, shot.Name)
	if err != nil {
		return tool.Result{}, one.lost(err)
	}
	result := tool.Result{}
	note := ""
	switch {
	case http.DetectContentType(data) != "image/png":
		note = "; it is no picture"
	case len(data) > mostPicture:
		note = fmt.Sprintf("; at %d bytes it is too large to show here", len(data))
	default:
		result.Images = []llm.Block{{Kind: llm.Image, Name: shot.Name, MIME: "image/png", Data: data}}
	}
	result.Text = one.mask(fmt.Sprintf("Screenshot of %s (%s in %s/.media)%s.\n%s", in.URL, shot.Name, sandbox.Root, note, console(shot.Errors))).text
	return result, nil
}
