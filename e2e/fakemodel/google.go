package fakemodel

import (
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"
)

type account struct {
	once sync.Once
	key  *rsa.PrivateKey
}

const accessToken = "stub-access-token"

var theKey = sync.OnceValue(func() *rsa.PrivateKey {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		panic(err)
	}
	return key
})

func (m *Model) Account() string {
	m.account.once.Do(func() { m.account.key = theKey() })
	der, err := x509.MarshalPKCS8PrivateKey(m.account.key)
	if err != nil {
		panic(err)
	}
	out, _ := json.Marshal(map[string]string{"type": "service_account", "client_email": "lumi@example.iam.gserviceaccount.com", "private_key_id": "stub", "private_key": string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}))})
	return string(out)
}

func (m *Model) SignIns() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.issued)
}

func (m *Model) SignIn() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		parts := strings.Split(r.PostFormValue("assertion"), ".")
		valid := r.URL.Path == "/token" && r.PostFormValue("grant_type") == "urn:ietf:params:oauth:grant-type:jwt-bearer" && len(parts) == 3 && m.account.key != nil
		if valid {
			sum := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
			signature, _ := base64.RawURLEncoding.DecodeString(parts[2])
			claims, _ := base64.RawURLEncoding.DecodeString(parts[1])
			valid = rsa.VerifyPKCS1v15(&m.account.key.PublicKey, crypto.SHA256, sum[:], signature) == nil && strings.Contains(string(claims), `"aud":"https://oauth2.googleapis.com/token"`)
		}
		if !valid {
			answer(w, 400, map[string]string{"error": "invalid_grant", "error_description": "Invalid JWT Signature."})
			return
		}
		m.mu.Lock()
		m.issued = append(m.issued, time.Now().Add(3599*time.Second))
		token := fmt.Sprintf("%s-%d", accessToken, len(m.issued))
		m.mu.Unlock()
		answer(w, 200, map[string]any{"access_token": token, "expires_in": 3599, "token_type": "Bearer"})
	})
}

var vertexModel = regexp.MustCompile(`/publishers/(anthropic|google)/models/([^/:]+):(streamRawPredict|streamGenerateContent)$`)

func (m *Model) Vertex() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		in := vertexModel.FindStringSubmatch(r.URL.Path)
		if in == nil {
			w.WriteHeader(404)
			io.WriteString(w, "<html>not found</html>")
			return
		}
		if !keyed(r, Key) && !m.signedIn(r) {
			refuseGoogle(w, 401, "UNAUTHENTICATED", "synthetic access token required")
			return
		}
		shape := wire{check: func(req Request) string { return geminiProblem(req) }, refuse: refuseGoogle, send: sendGemini}
		if in[1] == "anthropic" {
			shape = m.claude(":streamRawPredict")
		}
		read := shape.read
		shape.read = func(r *http.Request, body []byte) (Request, string) {
			if read == nil {
				req, text := readGemini(body)
				req.Model = in[2]
				return req, text
			}
			var fields struct {
				Model   *string `json:"model"`
				Version string  `json:"anthropic_version"`
			}
			json.Unmarshal(body, &fields)
			req, text := read(r, body)
			if fields.Model != nil || fields.Version != "vertex-2023-10-16" {
				text = "anthropic_version: vertex-2023-10-16 is required and model is not allowed"
			}
			req.Model = in[2]
			return req, text
		}
		m.serve(w, r, shape)
	})
}

func refuseGoogle(w http.ResponseWriter, status int, kind, text string) {
	answer(w, status, []any{map[string]any{"error": map[string]any{"code": status, "message": text, "status": strings.ToUpper(kind)}}})
}

type geminiPart struct {
	Text      string `json:"text"`
	Signature string `json:"thoughtSignature"`
	Inline    *struct {
		MimeType string `json:"mimeType"`
		Data     string `json:"data"`
	} `json:"inlineData"`
	Call *struct {
		ID   string          `json:"id"`
		Name string          `json:"name"`
		Args json.RawMessage `json:"args"`
	} `json:"functionCall"`
	Response *struct {
		ID       string            `json:"id"`
		Name     string            `json:"name"`
		Response map[string]string `json:"response"`
	} `json:"functionResponse"`
}

type geminiBody struct {
	Contents []struct {
		Role  string       `json:"role"`
		Parts []geminiPart `json:"parts"`
	} `json:"contents"`
	System struct{ Parts []geminiPart } `json:"systemInstruction"`
	Tools  []struct {
		Functions []ToolName `json:"functionDeclarations"`
	} `json:"tools"`
}

func readGemini(body []byte) (Request, string) {
	var in geminiBody
	if json.Unmarshal(body, &in) != nil || len(in.Contents) == 0 {
		return Request{}, "a generateContent request is expected"
	}
	out := Request{Stream: true}
	var system []map[string]string
	for _, p := range in.System.Parts {
		system = append(system, map[string]string{"type": "text", "text": p.Text})
	}
	out.System, _ = json.Marshal(system)
	for _, t := range in.Tools {
		out.Tools = append(out.Tools, t.Functions...)
	}
	var open, named []string
	for i, c := range in.Contents {
		role := map[string]string{"user": "user", "model": "assistant"}[c.Role]
		if role == "" || len(c.Parts) == 0 {
			return out, "contents: a role is unknown or a content is empty"
		}
		var parts []map[string]any
		answered := 0
		for j, p := range c.Parts {
			switch {
			case p.Call != nil:
				id := fmt.Sprintf("%s-%d-%d", p.Call.Name, i, j)
				open, named = append(open, id), append(named, p.Call.ID)
				parts = append(parts, map[string]any{"type": "tool_use", "id": id, "name": p.Call.Name, "input": p.Call.Args, "signature": p.Signature})
			case p.Response != nil:
				if answered >= len(open) || !strings.HasPrefix(open[answered], p.Response.Name+"-") {
					return out, "the number of function response parts is not equal to the number of function call parts"
				}
				if p.Response.ID != named[answered] {
					return out, "the id of a function response does not match its function call"
				}
				parts = append(parts, map[string]any{"type": "tool_result", "tool_use_id": open[answered], "content": p.Response.Response["result"] + p.Response.Response["error"]})
				answered++
			case p.Inline != nil:
				parts = append(parts, map[string]any{"type": "document", "source": map[string]string{"type": "base64", "media_type": p.Inline.MimeType, "data": p.Inline.Data}})
			default:
				parts = append(parts, map[string]any{"type": "text", "text": p.Text})
			}
		}
		if role == "user" {
			if answered != len(open) {
				return out, "the number of function response parts is not equal to the number of function call parts"
			}
			open, named = nil, nil
		}
		raw, _ := json.Marshal(parts)
		out.Messages = append(out.Messages, Message{Role: role, Content: raw})
	}
	return out, ""
}

func geminiProblem(req Request) string {
	if strings.HasPrefix(req.Model, "gemini-2") {
		return ""
	}
	for i := len(req.Messages) - 1; i >= 0; i-- {
		first := true
		for _, b := range req.Blocks(i) {
			if req.Messages[i].Role == "user" && b.Type != "tool_result" {
				return ""
			}
			if b.Type == "tool_use" && first {
				if !strings.HasPrefix(b.Signature, "stubsig") && b.Signature != "skip_thought_signature_validator" {
					return "Function call is missing a thought_signature in functionCall parts: " + b.Name
				}
				first = false
			}
		}
	}
	return ""
}

func sendGemini(w http.ResponseWriter, req Request, reply *Reply, size int) {
	w.Header().Set("Content-Type", "text/event-stream")
	thought, signed := "", false
	chunk := func(finish string, parts ...map[string]any) {
		candidate := map[string]any{"content": map[string]any{"role": "model", "parts": parts}}
		if finish != "" {
			candidate["finishReason"] = finish
		}
		event(w, "", map[string]any{"candidates": []any{candidate}, "modelVersion": req.Model, "responseId": "stub",
			"usageMetadata": map[string]int{"promptTokenCount": tokens(size), "candidatesTokenCount": written(reply), "thoughtsTokenCount": len(thought), "totalTokenCount": tokens(size) + written(reply)}})
	}
	for _, b := range reply.Content {
		switch b.Type {
		case "thinking":
			thought = "stubsig" + unique("")
		case "tool_use":
			if thought == "" && !signed {
				thought = "stubsig" + unique("")
			}
			call := map[string]any{"name": b.Name, "args": b.Input}
			if strings.Contains(req.Path, "/v1beta1/") {
				call["id"] = "fc-" + unique("")
			}
			part := map[string]any{"functionCall": call}
			if thought != "" {
				part["thoughtSignature"] = thought
			}
			chunk("", part)
			thought, signed = "", true
		default:
			half := len([]rune(b.Text)) / 2
			chunk("", map[string]any{"text": string([]rune(b.Text)[:half])})
			chunk("", map[string]any{"text": string([]rune(b.Text)[half:])})
		}
		if reply.Cut {
			return
		}
	}
	last := map[string]any{"text": ""}
	if thought != "" {
		last["thoughtSignature"] = thought
	}
	finish := "STOP"
	if reply.StopReason == "max_tokens" {
		finish = "MAX_TOKENS"
	}
	chunk(finish, last)
}

func (m *Model) signedIn(r *http.Request) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	for i, until := range m.issued {
		if keyed(r, fmt.Sprintf("%s-%d", accessToken, i+1)) && time.Now().Before(until) {
			return true
		}
	}
	return false
}
