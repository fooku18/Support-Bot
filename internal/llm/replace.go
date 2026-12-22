package llm

import "encoding/json"

func Replace(messages []Message, note string, which func(message int, b Block) bool) (out []Message, changed []int) {
	for i, m := range messages {
		blocks := make([]Block, 0, len(m.Blocks))
		touched := false
		for _, b := range m.Blocks {
			switch {
			case m.Role == User && which(i, b):
				b, touched = Block{Kind: Text, Text: note}, true
			case m.Role == Assistant && len(changed) > 0 && isThinking(b):
				touched = true
				continue
			}
			blocks = append(blocks, b)
		}
		if touched {
			changed = append(changed, i)
			m.Blocks = blocks
		}
		out = append(out, m)
	}
	return out, changed
}

func isThinking(b Block) bool {
	var native struct{ Type string }
	return b.Kind == Native && json.Unmarshal(b.Native, &native) == nil && (native.Type == "thinking" || native.Type == "redacted_thinking")
}
