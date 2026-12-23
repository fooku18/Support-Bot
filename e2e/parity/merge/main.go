package main

import (
	"cmp"
	"fmt"
	"os"
	"path/filepath"

	"lumi/e2e/parity"
)

const records = "e2e/parity/recorded"

func main() {
	if len(os.Args) < 2 || len(os.Args) > 3 {
		fmt.Fprintln(os.Stderr, "usage, at the root of the repository: go run ./e2e/parity/merge <transcripts of this version> [<transcripts of the TypeScript version>]")
		os.Exit(2)
	}
	for _, name := range parity.Names() {
		read := func(dir string) string {
			text, err := os.ReadFile(filepath.Join(dir, name+".txt"))
			if err != nil && !os.IsNotExist(err) {
				panic(err)
			}
			return string(text)
		}
		earlier := read(records)
		was := parity.Baseline(earlier)
		if len(os.Args) == 3 {
			was = cmp.Or(parity.Decided(read(os.Args[2])), was)
		}
		record, open := parity.Merge(was, cmp.Or(read(os.Args[1]), parity.Now(earlier)), earlier)
		if err := os.WriteFile(filepath.Join(records, name+".txt"), []byte(record), 0o644); err != nil {
			panic(err)
		}
		if open > 0 {
			fmt.Printf("%s: %d differences without a reason\n", name, open)
		}
	}
}
