package plugin

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"

	"github.com/BurntSushi/toml"
)

// Manifest is a user plugin's sidecar TOML (`<name>.toml`). It is the gate that
// proves an executable is meant to be run as a Nine plugin: a binary without a
// manifest beside it is never executed. The manifest declares intent only — the
// authoritative tool list still comes from plugin.describe at load time — so it
// needs just a name and an entrypoint.
type Manifest struct {
	// Name is the declared plugin identity, surfaced in `nine plugins`.
	Name string `toml:"name"`
	// Entrypoint is the path to the plugin binary, resolved relative to the
	// manifest file's directory (e.g. "./weather").
	Entrypoint string `toml:"entrypoint"`
	// Wasm is the path to a Wasm plugin module (wasip1 core module or wasip2
	// component), resolved like entrypoint; the wasm-runner hosts it instead of
	// spawning a process (adr/wasm-agents.md, P3). Exactly one of entrypoint
	// and wasm must be set. Format is the module kind: "wasip1" (default) or
	// "wasip2".
	Wasm   string `toml:"wasm,omitempty"`
	Format string `toml:"format,omitempty"`
	// Transport is how the plugin speaks MCP: "http" (the default) serves
	// streamable HTTP on the socket the daemon allocates (NINE_PLUGIN_SOCKET),
	// concurrent; "stdio" speaks MCP over its stdin/stdout pipes, serial.
	// (adr/modular_nine.md §9.6.)
	Transport string `toml:"transport,omitempty"`
}

// LoadManifest reads and validates one manifest file. Name and entrypoint are
// required; transport is optional and must be a known value — a missing or
// malformed field is an error, so an incomplete manifest is caught before its
// binary is ever executed.
func LoadManifest(path string) (Manifest, error) {
	var m Manifest
	md, err := toml.DecodeFile(path, &m)
	if err != nil {
		return Manifest{}, fmt.Errorf("parse manifest: %w", err)
	}
	if undecoded := md.Undecoded(); len(undecoded) > 0 {
		return Manifest{}, fmt.Errorf("unknown manifest key %q", undecoded[0].String())
	}
	if m.Name == "" {
		return Manifest{}, fmt.Errorf("manifest missing required field: name")
	}
	if (m.Entrypoint == "") == (m.Wasm == "") {
		return Manifest{}, fmt.Errorf("manifest must declare exactly one of entrypoint (native binary) or wasm (Wasm module)")
	}
	switch m.Format {
	case "", "wasip1":
		m.Format = "wasip1"
	case "wasip2":
	default:
		return Manifest{}, fmt.Errorf("manifest format %q is not one of \"wasip1\", \"wasip2\"", m.Format)
	}
	if m.Wasm != "" && m.Format == "wasip2" && filepath.Ext(m.Wasm) != ".wasm" {
		return Manifest{}, fmt.Errorf("manifest wasm %q should end in .wasm", m.Wasm)
	}
	switch m.Transport {
	case "", TransportHTTP:
		m.Transport = TransportHTTP
	case TransportStdio:
	default:
		return Manifest{}, fmt.Errorf("manifest transport %q is not one of %q, %q", m.Transport, TransportHTTP, TransportStdio)
	}
	return m, nil
}

// discovered is one candidate user plugin found in the scan directory. Err is
// set when the manifest is malformed or its binary is missing — the candidate is
// then reported as skipped rather than executed.
type discovered struct {
	Name         string
	ManifestPath string
	BinaryPath   string
	WasmPath     string // set for wasm-artifact manifests (P3)
	Format       string // "wasip1" | "wasip2"
	Transport    string
	Err          error
}

// discoverPlugins scans dir for `*.toml` manifests (top level only, matching the
// flat sidecar layout) and pairs each with its entrypoint binary. It resolves and
// stat-checks the binary but does not execute anything. Results are sorted by
// name for deterministic load order (which settles user-vs-user tool collisions).
// A missing or empty dir yields no candidates.
func discoverPlugins(dir string) []discovered {
	if dir == "" {
		return nil
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil // absent dir: user plugins disabled
	}

	var out []discovered
	for _, e := range entries {
		if e.IsDir() || filepath.Ext(e.Name()) != ".toml" {
			continue
		}
		manifestPath := filepath.Join(dir, e.Name())
		name := e.Name()[:len(e.Name())-len(".toml")]
		d := discovered{Name: name, ManifestPath: manifestPath}

		m, err := LoadManifest(manifestPath)
		if err != nil {
			d.Err = err
			out = append(out, d)
			continue
		}
		if m.Name != "" {
			d.Name = m.Name
		}
		d.Format = m.Format
		if m.Wasm != "" {
			wasm := m.Wasm
			if !filepath.IsAbs(wasm) {
				wasm = filepath.Join(dir, wasm)
			}
			d.WasmPath = wasm
			if info, err := os.Stat(wasm); err != nil {
				d.Err = fmt.Errorf("wasm artifact %q not found: %w", m.Wasm, err)
			} else if info.IsDir() {
				d.Err = fmt.Errorf("wasm artifact %q is a directory, not a module", m.Wasm)
			}
		} else {
			bin := m.Entrypoint
			if !filepath.IsAbs(bin) {
				bin = filepath.Join(dir, bin)
			}
			d.BinaryPath = bin
			if info, err := os.Stat(bin); err != nil {
				d.Err = fmt.Errorf("entrypoint %q not found: %w", m.Entrypoint, err)
			} else if info.IsDir() {
				d.Err = fmt.Errorf("entrypoint %q is a directory, not an executable", m.Entrypoint)
			}
		}
		d.Transport = m.Transport
		out = append(out, d)
	}

	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}
