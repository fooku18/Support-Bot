package run

import (
	"fmt"

	"lumi/internal/llm"
)

const (
	lastStepNote  = "This is the last step of this run and no more tool calls are possible. Answer now with the bottom line from what you have found."
	lengthNote    = "Your last response hit the per-response output limit (%d tokens incl. reasoning) and was discarded; nothing in it was executed. Keep reasoning short and make one smaller complete action: one file per write, build long files with several edit_file calls."
	noticeTooLong = "This is more than I can read at once. Leave out a file or shorten the text, then ask again."
	lengthRetries = 2
)

func (j *job) notes(last bool) []llm.Message {
	m := llm.Message{Role: llm.User, Run: j.ID}
	if j.cut > 0 {
		m.Blocks = append(m.Blocks, llm.Block{Kind: llm.Text, Text: fmt.Sprintf(lengthNote, j.model.MaxOutput)})
	}
	if last && j.Steps > 0 {
		m.Blocks = append(m.Blocks, llm.Block{Kind: llm.Text, Text: lastStepNote})
	}
	if len(m.Blocks) == 0 {
		return nil
	}
	return []llm.Message{m}
}
