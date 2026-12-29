/**
 * Operations the UI deliberately does not use, each with why (adr/web-ui.md
 * §8). coverage.test.ts fails on an operation neither used nor listed here, and
 * on an entry here that the UI has started to use.
 */
export const unused: Record<string, string> = {
  sendMessage: 'The chat sends a turn over its WebSocket, which also streams the reply and carries answers.',
  streamMessages: 'The SSE form of a turn’s stream; the chat streams over its WebSocket instead.',
  cancelTurn: 'The chat cancels a running turn over its WebSocket.',
  attachSession: 'Attaching registers a terminal client; the chat follows a session over its WebSocket.',
  getGoal: 'A goal shows attached to its pursue process on the Agents page, which reads the whole list.',
  listWorkflows: 'A workflow shows as a tool-call box in the conversation that runs it; there is no workflow list page.',
  stopWorkflow: 'The workflow’s lifecycle is driven by the agent’s own tools; the UI shows it in the conversation.',
  failWorkflow: 'Same: marked failed by the agent’s tools, shown in the conversation’s workflow box.',
  getSession: 'The Sessions view reads one session from the roster, which carries every field.',
  getHealth: 'The API server’s liveness probe for a load balancer; the UI learns reachability from /auth/session.',
  llmComplete: 'One-shot LLM completion for external agents (adr/agent-processes.md P2); the UI drives turns through conversations, never raw completions.',
  patchProcess: 'Process definitions are edited from the CLI (`nine process update`); the Agents page shows the roster, and its process detail has no editor yet (adr/web-ui.md §8).',
  getSelfModel: 'The self-model is per agent now: each agent’s definition carries it (Builder) and its reflections show under System → Reflections; the daemon-global GET /self-model view was removed with the global self-reflection.',
};
