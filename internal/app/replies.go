package app

import (
	"fmt"

	"lumi/internal/decide"
	"lumi/internal/llm"
)

func decider(key string, models *llm.Catalog) (*decide.Decider, error) {
	if key != "" && models.Model(key).Key != key {
		return nil, fmt.Errorf("THREAD_REPLY_MODEL %q names no entry of MODEL_CATALOG", key)
	}
	return &decide.Decider{Models: models, Model: key}, nil
}
