package program

import (
	_ "lumi/cmd/lumi/inside"
	"lumi/e2e/compiled"
	_ "lumi/internal/app"
)

var Build = compiled.Once("cmd/lumi")
