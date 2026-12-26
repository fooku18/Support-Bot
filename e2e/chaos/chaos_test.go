package chaos

import (
	"os"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestManyThreadsInAStorm(t *testing.T) {
	plan := Plan{Seed: 1, Lives: 6, Storm: 15 * time.Second, Calm: 5 * time.Minute, Kills: true, Coding: true}
	if text := os.Getenv("LUMI_CHAOS"); text != "" {
		plan.Comments = true
		for part := range strings.FieldsSeq(text) {
			name, value, _ := strings.Cut(part, "=")
			number, _ := strconv.Atoi(value)
			switch name {
			case "seed":
				plan.Seed = uint64(number)
			case "lives":
				plan.Lives = number
			case "storm":
				plan.Storm, _ = time.ParseDuration(value)
			case "coding":
				plan.Coding = value == "on"
			case "kills":
				plan.Kills = value == "on"
			}
		}
	}
	Run(t, plan)
}
