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

const longestVideo = 30

type pageInput struct {
	URL     string `json:"url"`
	Width   int    `json:"width"`
	Height  int    `json:"height"`
	Seconds int    `json:"seconds"`
}

func (in pageInput) page(r tool.Request) sandbox.Page {
	return sandbox.Page{Call: commandID(r), URL: in.URL, Width: orDefault(in.Width, 1280), Height: orDefault(in.Height, 800), Seconds: in.Seconds}
}

func console(errors []string) string {
	if len(errors) == 0 {
		return "No console errors."
	}
	return "Console errors:\n- " + strings.Join(errors, "\n- ")
}

func (s *Service) screenshot(ctx context.Context, r tool.Request, one *session, in pageInput) (tool.Result, error) {
	shot, err := sandbox.CallFor[sandbox.Media](ctx, one.client, "screenshot", in.page(r), 2*time.Minute)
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

func (s *Service) recordVideo(ctx context.Context, r tool.Request, one *session, in pageInput) (string, error) {
	video, err := sandbox.CallFor[sandbox.Media](ctx, one.client, "video", in.page(r), 3*time.Minute)
	if err != nil {
		return "", one.lost(err)
	}
	return one.mask(fmt.Sprintf("Recorded %s (%d bytes, %s) of %s; it stays in %s/.media in the sandbox until a merge request can attach it.\n%s",
		video.Name, video.Size, seconds(video.Length), in.URL, sandbox.Root, console(video.Errors))).text, nil
}

func (s *Service) Media(ctx context.Context, conversation, name string) ([]byte, error) {
	one, err := s.load(ctx, conversation)
	if err != nil {
		return nil, err
	}
	if err := one.lock(ctx); err != nil {
		return nil, err
	}
	defer one.unlock()
	if there, err := one.connected(ctx); err != nil || !there {
		return nil, fmt.Errorf("the recording %s is gone with its sandbox", name)
	}
	return one.client.Media(ctx, name)
}
