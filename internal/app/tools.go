package app

import (
	"lumi/internal/access"
	"lumi/internal/integrations/slacktool"
	"lumi/internal/tool"
)

func tools(guard *access.Guard) []tool.Tool {
	return []tool.Tool{slacktool.User(guard)}
}
