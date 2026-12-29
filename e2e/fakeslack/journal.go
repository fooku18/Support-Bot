package fakeslack

import (
	"encoding/json"
	"net/url"
	"slices"
)

type Happening struct {
	Remark  any
	Method  string
	Channel string
	Params  url.Values
	Message Message
}

func (s *Slack) Remark(channel string, remark any) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.journal = append(s.journal, Happening{Remark: remark, Channel: channel})
}

func (s *Slack) KeepPlace(channel string, meanwhile any) (remark func(any)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	at := len(s.journal)
	s.journal = append(s.journal, Happening{Remark: meanwhile, Channel: channel})
	return func(remark any) {
		s.mu.Lock()
		defer s.mu.Unlock()
		s.journal[at].Remark = remark
	}
}

func (s *Slack) Journal(channel string) []Happening {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.DeleteFunc(slices.Clone(s.journal), func(h Happening) bool { return h.Channel != channel })
}

func (s *Slack) Unhandled(channel string) (n int) {
	s.sockets.mu.Lock()
	defer s.sockets.mu.Unlock()
	for _, e := range s.sockets.envelopes {
		place, _ := e.payload["channel"].(reply)
		event, _ := e.payload["event"].(reply)
		if !e.acked && (place["id"] == channel || event["channel"] == channel) {
			n++
		}
	}
	return n
}

func (s *Slack) record(method string, p url.Values, out reply) {
	if out["ok"] != true {
		return
	}
	h := Happening{Method: method, Channel: p.Get("channel"), Params: p}
	switch method {
	case "chat.postMessage", "chat.update", "chat.delete":
		h.Message = s.find(h.Channel, out["ts"].(string)).clone()
	case "reactions.add", "reactions.remove":
		h.Message = s.find(h.Channel, p.Get("timestamp")).clone()
	case "chat.postEphemeral":
	case "files.completeUploadExternal":
		h.Channel = p.Get("channel_id")
		var files []struct {
			ID string `json:"id"`
		}
		json.Unmarshal([]byte(p.Get("files")), &files)
		h.Message = Message{Channel: h.Channel, ThreadTS: p.Get("thread_ts"), Text: p.Get("initial_comment")}
		for _, f := range files {
			h.Message.Files = append(h.Message.Files, s.files[f.ID])
		}
	case "views.open":
		h.Channel = s.pressedIn[p.Get("trigger_id")]
	default:
		return
	}
	s.journal = append(s.journal, h)
}
