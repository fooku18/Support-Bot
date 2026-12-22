package gitlabapi_test

import (
	"testing"

	"lumi/internal/gitlabapi"
	"lumi/internal/spec"
)

func TestALogReadsLikeText(t *testing.T) {
	spec.Covers(t, "GLB-12")
	for log, want := range map[string]string{
		"\x1b[0KRunning \x1b[32;1mtest\x1b[0;m\r\nnext\x00\x07\n": "Running test\nnext\n",
		"10%\r20%\r100%\ndone\r":                                  "100%\ndone",
		"section_start:1700000000:build_step[collapsed=true]\r\x1b[0KBuild\nmade\nsection_end:1700000009:build_step\r\x1b[0K\n":    "[section build_step] Build\nmade\n[end section build_step]\n",
		"\x1b]8;;https://example.com\x07link\x1b]8;;\x07 text":                                                                     "link text",
		"2026-12-22T10:00:01.123456Z 00O start\n2026-12-22T10:00:02.123456Z 01E  indented\n2026-12-22T10:00:03.123456Z 00O\nplain": "10:00:01 start\n10:00:02  indented\n10:00:03\nplain",
		"2026-12-22T10:00:01.123456Z 00O 1/2\r\n2026-12-22T10:00:02.123456Z 00O+\r2/2\n2026-12-22T10:00:03.123456Z 00O end\n":      "10:00:01 2/2\n10:00:03 end\n",
		"deployed at 2026-12-22T10:00:01.123456Z 00O by hand":                                                                      "deployed at 2026-12-22T10:00:01.123456Z 00O by hand",
	} {
		if got := gitlabapi.Readable(log); got != want {
			t.Errorf("%q\n reads %q\n  want %q", log, got, want)
		}
	}
}
