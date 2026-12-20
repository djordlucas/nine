// Port of stub.go, the `!wasmassets` build variant of this package. In Go,
// building without the wasmassets tag selected this file: RunnerBinary and
// AgentModule returned nil and the daemon resolved the runner and agent module
// from disk instead (NINE_WASM_RUNNER_BIN / NINE_WASM_AGENT_MODULE, or files
// next to the nine binary). The TypeScript port has no build tags — whether
// the assets are "embedded" is decided at runtime by whether the assets/
// directory ships next to this module. These are the fallback values used when
// it does not; they are exactly the nil returns this file provided in Go.

// runnerBinaryWithoutAssets is stub.go's RunnerBinary: null when nine was built
// without the wasmassets tag.
export function runnerBinaryWithoutAssets(): null {
  return null;
}

// agentModuleWithoutAssets is stub.go's AgentModule: (nil, "") when nine was
// built without the wasmassets tag.
export function agentModuleWithoutAssets(): [bytes: null, format: string] {
  return [null, ""];
}
