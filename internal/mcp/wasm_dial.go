//go:build wasip1 || wasip2 || tinygo

package mcp

import (
	"context"
	"encoding/json"
	"errors"
)

// WASI has no Unix sockets and no outbound HTTP in the wasm build, so the
// socket/HTTP transports are unavailable; a wasm module talks to MCP servers
// over stdio only (DialStdioEnv).

// DialHTTP is unavailable in the wasm build.
func DialHTTP(url string, headers map[string]string, opts ...ConnOption) Conn {
	return errorConn{err: errors.New("mcp: HTTP transport not available in wasm")}
}

// DialSocket is unavailable in the wasm build.
func DialSocket(socketPath string, opts ...ConnOption) Conn {
	return errorConn{err: errors.New("mcp: unix socket transport not available in wasm")}
}

type errorConn struct{ err error }

func (c errorConn) Call(ctx context.Context, method string, params any) (json.RawMessage, error) {
	return nil, c.err
}
func (c errorConn) Notify(method string, params any) error { return c.err }
func (c errorConn) Stop() error                             { return c.err }
func (c errorConn) Exited() <-chan struct{}                 { return nil }
func (c errorConn) StoppedDeliberately() bool               { return false }
func (c errorConn) SpillDir() string                        { return "" }
