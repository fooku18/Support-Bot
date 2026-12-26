package mcp

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
)

const mostBytes = 4_000_000

var (
	errOdd   = errors.New("it is no message of MCP")
	errShort = errors.New("it ended too early")
	errEmpty = errors.New("it has no content")
)

type message struct {
	ID     json.RawMessage `json:"id"`
	Method string          `json:"method"`
	Result json.RawMessage `json:"result"`
	Error  *Error          `json:"error"`
}

func answer(res *http.Response, id int64, reply func(message)) (json.RawMessage, error) {
	body := http.MaxBytesReader(nil, res.Body, mostBytes)
	if kind, _, _ := mime.ParseMediaType(res.Header.Get("Content-Type")); kind == "text/event-stream" {
		return fromStream(body, id, reply)
	}
	raw, err := io.ReadAll(body)
	if err != nil {
		return nil, err
	}
	var m message
	if json.Unmarshal(raw, &m) != nil || m.Error == nil && m.Result == nil {
		return nil, errOdd
	}
	return m.outcome()
}

func (m message) outcome() (json.RawMessage, error) {
	if m.Error != nil {
		return nil, m.Error
	}
	return m.Result, nil
}

func fromStream(body io.Reader, id int64, reply func(message)) (json.RawMessage, error) {
	own, _ := json.Marshal(id)
	lines := bufio.NewReader(body)
	var data []byte
	for {
		line, err := lines.ReadBytes('\n')
		line = bytes.TrimRight(line, "\r\n")
		if part, ok := bytes.CutPrefix(line, []byte("data:")); ok {
			data = append(append(data, bytes.TrimPrefix(part, []byte(" "))...), '\n')
		}
		if len(line) == 0 || err != nil {
			var m message
			switch read := json.Unmarshal(data, &m) == nil; {
			case read && m.Method == "" && (bytes.Equal(m.ID, own) || m.Error != nil):
				return m.outcome()
			case read && m.Method != "" && m.ID != nil:
				reply(m)
			}
			data = nil
		}
		if errors.Is(err, io.EOF) {
			return nil, errShort
		}
		if err != nil {
			return nil, err
		}
	}
}
