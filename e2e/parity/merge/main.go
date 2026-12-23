package main

import (
	"fmt"
	"os"
	"path/filepath"

	"lumi/e2e/parity"
)

func main() {
	if len(os.Args) != 4 {
		fmt.Fprintln(os.Stderr, "usage: merge <transcripts of the baseline> <transcripts of this version> <records>")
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
		record, open := parity.Merge(parity.Decided(read(os.Args[1])), read(os.Args[2]), read(os.Args[3]))
		if err := os.WriteFile(filepath.Join(os.Args[3], name+".txt"), []byte(record), 0o644); err != nil {
			panic(err)
		}
		if open > 0 {
			fmt.Printf("%s: %d differences without a reason\n", name, open)
		}
	}
}
