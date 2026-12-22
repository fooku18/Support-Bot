package redact

import (
	"bytes"
	"encoding/json"
	"regexp"
	"strings"
)

var (
	secretKey = regexp.MustCompile(`(?i)^(?:` + headerName + `|` + secretName + `|` + plainSecret + `)$`)
	vagueKey  = regexp.MustCompile(`(?i)^(?:secret|token)$`)
	namingKey = regexp.MustCompile(`(?i)^(?:name|key|variable)$`)
)

func Text(text string) string {
	if start := strings.TrimSpace(text); (strings.HasPrefix(start, "{") || strings.HasPrefix(start, "[")) && json.Valid([]byte(text)) {
		return string(document([]byte(text)))
	}
	return Secrets(text)
}

func document(raw []byte) []byte {
	var out bytes.Buffer
	key, named := "", false
	for i := 0; i < len(raw); {
		if raw[i] != '"' {
			if raw[i] == '{' || raw[i] == '}' {
				key, named = "", false
			}
			out.WriteByte(raw[i])
			i++
			continue
		}
		end := i + 1
		for raw[end] != '"' {
			if raw[end] == '\\' {
				end++
			}
			end++
		}
		literal := raw[i : end+1]
		i = end + 1
		var text string
		json.Unmarshal(literal, &text)
		clean := Text(text)
		if bytes.HasPrefix(bytes.TrimLeft(raw[i:], " \t\r\n"), []byte(":")) {
			key = text
		} else if !pageToken.MatchString(key) && (secretKey.MatchString(key) || vagueKey.MatchString(key) && looksRandom(text) || named && strings.EqualFold(key, "value")) {
			clean = plain.hide(text)
		} else if namingKey.MatchString(key) {
			named = secretKey.MatchString(text) && !pageToken.MatchString(text)
		}
		if clean == text {
			out.Write(literal)
			continue
		}
		encoder := json.NewEncoder(&out)
		encoder.SetEscapeHTML(false)
		encoder.Encode(clean)
		out.Truncate(out.Len() - 1)
	}
	return out.Bytes()
}
