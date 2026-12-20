// Port of internal/plugin/trace.go.
//
// Trace-ID helpers live in ../mcp so the MCP client can carry the ID on
// the wire (HeaderRequestID, socket transport); these keep the package's public
// API stable for the daemon's own logging.

export {
  HeaderRequestID,
  contextWithRequestID,
  requestIDFromContext,
  newRequestID,
} from "../mcp/requestid.js";
