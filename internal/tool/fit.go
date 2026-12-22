package tool

import "sort"

const roomForMarks = 1_000

func Fit(least, most int, build func(n int) any) (Result, error) {
	most = min(most, maxText)
	cut := sort.Search(max(most-least, 0), func(cut int) bool {
		result, err := JSON(build(most - cut))
		return err != nil || len(result.Text) <= maxText-roomForMarks
	})
	return JSON(build(most - cut))
}
