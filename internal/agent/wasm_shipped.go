//go:build wasip1 || wasip2 || tinygo

package agent

import (
	"context"
	"encoding/json"
	"errors"
)

// WASI has no outbound network, so the shipped web/http tools are stubs in
// the wasm build; the daemon side can serve them if the deployment routes web
// tools through it.

var errNoNetworkWasm = errors.New("web/http tools are not available in a wasm agent module (no network capability)")

func shippedHTTPGet(ctx context.Context, args json.RawMessage) (string, error)  { return "", errNoNetworkWasm }
func shippedHTTPPost(ctx context.Context, args json.RawMessage) (string, error) { return "", errNoNetworkWasm }
func shippedWebPageRead(ctx context.Context, args json.RawMessage) (string, error) {
	return "", errNoNetworkWasm
}
func shippedWebSearch(ctx context.Context, args json.RawMessage) (string, error) { return "", errNoNetworkWasm }
