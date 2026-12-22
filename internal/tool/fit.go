package tool

import "sort"

const (
	roomForMarks = 1_000
	shortened    = "the answer was shortened to fit; ask a narrower question"
)

func Fit(least, most int, build func(n int) any) (Result, error) {
	most = min(most, maxText)
	cut := sort.Search(max(most-least, 0), func(cut int) bool {
		result, err := JSON(build(most - cut))
		return err != nil || len(result.Text) <= maxText-roomForMarks
	})
	return JSON(build(most - cut))
}

func FitLists(build func(note string, keep func(length int) int) any) (Result, error) {
	spare := 0
	build("", func(length int) int {
		spare += max(length-1, 0)
		return length
	})
	return Fit(0, spare, func(n int) any {
		cut, note := spare-n, ""
		if cut > 0 {
			note = shortened
		}
		return build(note, func(length int) int {
			drop := min(cut, max(length-1, 0))
			cut -= drop
			return length - drop
		})
	})
}
