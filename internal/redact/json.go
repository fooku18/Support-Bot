package redact

import (
	"bytes"
	"encoding/json"
	"regexp"
)

var secretKey = regexp.MustCompile(`(?i)^(?:(?:proxy-)?authorization|(?:private|job|deploy)-token|[a-z0-9_]*[a-z0-9]_+` + secretWords + `|password)$`)

func JSON(raw json.RawMessage) json.RawMessage {
	var out bytes.Buffer
	secret := false
	for i := 0; i < len(raw); {
		if raw[i] != '"' {
			secret = secret && raw[i] != '}'
			out.WriteByte(raw[i])
			i++
			continue
		}
		end := i + 1
		for end < len(raw) && raw[end] != '"' {
			if raw[end] == '\\' {
				end++
			}
			end++
		}
		end = min(end+1, len(raw))
		literal := raw[i:end]
		i = end
		var text string
		if json.Unmarshal(literal, &text) != nil {
			out.Write(literal)
			continue
		}
		clean := Secrets(text)
		if bytes.HasPrefix(bytes.TrimLeft(raw[end:], " \t\r\n"), []byte(":")) {
			secret = secretKey.MatchString(text) && !pageToken.MatchString(text)
		} else if secret {
			clean = hide(text)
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
