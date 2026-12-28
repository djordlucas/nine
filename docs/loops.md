# Loops — the agent's runtime as agent state

A loop is what makes an agent an agent: the code that runs its turns. Since
[agent-db-consolidation](../adr/agent-db-consolidation.md) §2, the loop is
**agent state** — a content-addressed wasm blob in the agent's own database,
adopted under probation, extractable only through the daemon's verified cache —
and this page describes the language half: how a loop is **authored**.

## The language is JavaScript

A loop is JavaScript against a host-interface SDK, compiled to wasm with
[Javy](https://github.com/bytecodealliance/javy) — QuickJS compiled to wasm.
One language and one toolchain serve stock and custom loops alike: the shipped
stock loop ([`loops/stock-loop.js`](../loops/stock-loop.js)) is authored against
the same SDK an agent's custom loop is.

The host interface is the wasmrunner's NDJSON-over-stdio bridge: the host writes
one task per line to the loop's stdin, the loop writes one result per line to
its stdout. The §2 host ABI covers:

| Primitive | Meaning |
|---|---|
| `host_abi` | The wasmrunner host-interface version the loop was built against. A daemon providing another version refuses to run the loop — a hard error naming both, never a silent adaptation. |
| `declarations` | The capabilities the loop may reach for. A declaration, never a grant: grants are the operator's (§7a). |
| `wake_at` | The loop asks the host to schedule its next cycle (§2b: the daemon grants and enforces scheduling). |
| `yield` | The loop ends this cycle; the trigger decides when the next one starts. |
| `mode` | The live policy — `run-until-stopped` is the stock behavior, where "pursue" and "reflect" collapse into loop variants. |

## The authoring rule

An agent may rewrite its own loop freely — the way it rewrites a skill — with
one rule: **a loop declaring capabilities the agent does not hold requires the
operator's approval before it runs at all, and no loop grants itself.** The
model-facing `loop_write` tool enforces the rule at write time (a declaration
beyond held grants is refused with the path to ask: `capability_request`); the
operator's adoption — the Builder, the REST surface — is that approval.

Every authoring path lands the same way (§2): the source is recorded in the
agent's database, the daemon-side toolchain compiles it, and the blob is
adopted into **probation** — the previous loop is the rollback target, the
first run promotes or rolls back, and the operator feed says so.

## The toolchain is a daemon-side service

The compile never runs client-side and never in an agent's sandbox: the agent
or the operator hands over source, the toolchain hands back a blob. The javy
binary is operator-provided — `NINE_JAVY_BIN`, or `javy` on `PATH`. Without it,
blob adoption (a pre-built `.wasm`) still works; authoring from source surfaces
a clear refusal.

The toolchain is exposed two ways:

- **In the daemon**: the `agent_loop_write` wire verb (and
  `PUT /agents/{id}/loop/source` over REST) compile through it directly.
- **As an MCP server** — §5's one form for shared tooling:

  ```toml
  [[mcp.server]]
  name = "javy"
  command = "nine"
  args = ["mcp", "javy"]
  ```

  `nine mcp javy` serves `loop_compile` (source in, `{wasm_base64, sha256,
  host_abi, toolchain}` out) and `loop_sdk` (the shipped stock loop source, the
  templated starting point).

## The Builder's loop step

The Builder's agent detail carries the loop view (§2c): provenance, declared
capabilities, host ABI, adoption state, rollback. Three paths compose a loop:

- **Stock** — the default; every agent is provisioned with the daemon's
  bundled module, provenance "daemon build".
- **Templated** — "Edit source" opens the loop's JavaScript, prefilled with the
  current source or the stock loop; the declarations ride beside it for review.
- **Generated** — a loop proposed from the agent's role and self-model arrives
  the same way, as an agent-authored `loop_write` under the authoring rule.

## The model-facing tools

`loop_get` and `loop_write` are core tools, advertised like the skill tools.
`loop_get` describes the current loop — content address, provenance,
declarations, host ABI, adoption state — and carries the JS source when the
loop was authored. `loop_write` records the source, compiles through the
daemon-side toolchain, and adopts into probation. Both land in the calling
agent's own database: the store the loop tools write is the session's agent
database, so no agent can touch another's runtime.
