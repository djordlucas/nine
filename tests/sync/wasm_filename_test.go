package sync

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestNoWasmSuffixedFilenames guards a Go toolchain trap hit twice during the
// wasm work: a file named *_wasm.go carries an implicit GOARCH=wasm build
// constraint, so it is silently excluded from native builds regardless of its
// //go:build line. wasm-only sources must be named wasm_*.go (or similar) with
// an explicit //go:build wasip1 || wasip2 || tinygo line.
func TestNoWasmSuffixedFilenames(t *testing.T) {
	repo := "../.."
	var bad []string
	err := filepath.WalkDir(repo, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			switch d.Name() {
			case ".git", "vendor", "node_modules", "dist":
				return filepath.SkipDir
			}
			return nil
		}
		if strings.HasSuffix(d.Name(), "_wasm.go") {
			bad = append(bad, path)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(bad) > 0 {
		t.Fatalf("files with implicit GOARCH=wasm filename suffix (rename to wasm_*.go + explicit build tag):\n%s", strings.Join(bad, "\n"))
	}
}
