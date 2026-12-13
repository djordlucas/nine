package agent

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
)

func TestGoRunHandler(t *testing.T) {
	d := New()
	RegisterGoRun(d,
		func(ctx context.Context, src string) ([]byte, string, error) {
			if !strings.Contains(src, "package main") {
				t.Errorf("compile got source without package main")
			}
			return []byte("wasm-bytes"), "wasip1", nil
		},
		func(ctx context.Context, wasm []byte, format string) (string, error) {
			if string(wasm) != "wasm-bytes" || format != "wasip1" {
				t.Errorf("run got %q %q", wasm, format)
			}
			return "hello from wasm\n", nil
		},
	)
	args, _ := json.Marshal(map[string]string{"source": "package main\nfunc main(){}"})
	cr, err := d.Dispatch(context.Background(), "go_run", args)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(cr.Output, "hello from wasm") {
		t.Fatalf("out=%q", cr.Output)
	}
}

func TestGoRunUnavailable(t *testing.T) {
	d := New()
	RegisterGoRun(d, nil, nil)
	args, _ := json.Marshal(map[string]string{"source": "package main"})
	if _, err := d.Dispatch(context.Background(), "go_run", args); err == nil {
		t.Fatal("expected refusal with nil seams")
	}
}
