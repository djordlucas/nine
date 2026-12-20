import type { Schemas } from './api/client';

/**
 * A conversation's timeline (adr/web-ui.md §5): what the transcript says
 * happened, then what the WebSocket reports as it happens. Pure functions over
 * plain data, so the chat view only renders.
 */

export type Item =
  | { kind: 'user'; text: string; turn?: number; pending?: boolean; ts?: string }
  | { kind: 'tool'; name: string; input?: unknown; output?: string; done: boolean; ts?: string }
  | { kind: 'agent'; id: string; task?: string; role?: string; status?: string; ts?: string }
  | { kind: 'reply'; text: string; turn?: number; streaming: boolean; ts?: string }
  | { kind: 'question'; id: string; question: string; options: string[]; origin?: string; answered?: string }
  | { kind: 'notice'; text: string }
  /** A workflow the agent runs, shown as a tool-call box: its steps and their statuses. */
  | { kind: 'workflow'; id: string; name: string; status: string; steps: { id: string; label: string; status: string }[] }
  /** The model's reasoning for one call, streamed as it is produced; never journaled. */
  | { kind: 'thinking'; step: number; text: string; done: boolean }
  | { kind: 'error'; text: string; cancelled: boolean };

type WorkflowItem = Extract<Item, { kind: 'workflow' }>;

/** The workflow tools, whose calls become a workflow box instead of a plain tool box. */
const WORKFLOW_TOOLS = new Set(['workflow_create', 'workflow_get', 'workflow_update', 'workflow_retry_step']);

function parseJSON(v: unknown): Record<string, unknown> {
  if (typeof v === 'string') {
    try {
      const p = JSON.parse(v);
      return p && typeof p === 'object' ? (p as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
}

function workflowOf(items: Item[], id: string): WorkflowItem | undefined {
  return items.findLast((i): i is WorkflowItem => i.kind === 'workflow' && i.id === id);
}

/** Folds one workflow tool call into the timeline as a workflow box; true when it was one. */
function applyWorkflowTool(items: Item[], name: string, input: unknown, output?: unknown, done?: boolean): boolean {
  if (!WORKFLOW_TOOLS.has(name)) return false;
  const inp = parseJSON(input);
  const out = done ? parseJSON(output) : {};
  switch (name) {
    case 'workflow_create': {
      if (!done) {
        const labels = Array.isArray(inp.steps) ? inp.steps.map(String) : [];
        items.push({
          kind: 'workflow',
          id: str0(out.id ?? inp.workflow_id),
          name: str0(inp.name) || 'Workflow',
          status: 'running',
          steps: labels.map((label, i) => ({ id: String(i), label, status: 'pending' })),
        });
      } else {
        upsertWorkflow(items, out);
      }
      return true;
    }
    case 'workflow_get': {
      if (done) upsertWorkflow(items, out);
      return true;
    }
    case 'workflow_update': {
      const wfId = str0(inp.workflow_id);
      // A create box not yet labelled with its id (the id arrives in the
      // create call's output) is this workflow.
      let wf = workflowOf(items, wfId) ?? items.findLast((i): i is WorkflowItem => i.kind === 'workflow' && i.id === '');
      if (!wf) {
        wf = { kind: 'workflow', id: wfId, name: 'Workflow', status: 'running', steps: [] };
        items.push(wf);
      }
      wf.id = wfId;
      const stepId = str0(inp.step_id);
      const status = str0(inp.status) || 'running';
      const step = wf.steps.find((s) => s.id === stepId);
      if (step) step.status = status;
      else wf.steps.push({ id: stepId, label: stepId, status });
      return true;
    }
    case 'workflow_retry_step': {
      const wf = workflowOf(items, str0(inp.workflow_id)) ?? items.findLast((i): i is WorkflowItem => i.kind === 'workflow' && i.id === '');
      const step = wf?.steps.find((s) => s.id === str0(inp.step_id));
      if (step) step.status = 'pending';
      return true;
    }
  }
  return true;
}

function str0(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/** Replaces or adds the workflow a tool call returned in full. */
function upsertWorkflow(items: Item[], out: Record<string, unknown>) {
  const id = str0(out.id);
  // A create box not yet labelled with its id is this workflow.
  let wf = workflowOf(items, id) ?? items.findLast((i): i is WorkflowItem => i.kind === 'workflow' && i.id === '');
  if (!wf) {
    wf = { kind: 'workflow', id, name: str0(out.name) || 'Workflow', status: str0(out.status) || 'running', steps: [] };
    items.push(wf);
  }
  wf.id = id;
  if (out.name) wf.name = str0(out.name);
  if (out.status) wf.status = str0(out.status);
  if (Array.isArray(out.step_list)) {
    wf.steps = out.step_list.map((s) => {
      const step = parseJSON(s);
      return { id: str0(step.id), label: str0(step.label) || str0(step.id), status: str0(step.status) || 'pending' };
    });
  }
}

export interface Chat {
  items: Item[];
  /** A turn is running: one this tab sent, or one the stream shows. */
  busy: boolean;
  /** What the running turn is doing, when the daemon says: "Planning", or a stage label. */
  stage?: string;
  /** How much of the context budget the latest model call used. */
  context?: { used: number; budget: number };
  /** The running turn's latest model call, by number, which a reasoning box is labelled with. */
  call?: number;
}

export const empty: Chat = { items: [], busy: false };

/** The timeline from a conversation's transcript. */
export function fromHistory(entries: Schemas['HistoryEntry'][]): Item[] {
  const items: Item[] = [];
  for (const e of entries) {
    switch (e.type) {
      case 'user_turn':
        items.push({ kind: 'user', text: e.text ?? '', turn: e.turn_number, ts: e.timestamp });
        break;
      case 'response':
        items.push({ kind: 'reply', text: e.text ?? '', turn: e.turn_number, streaming: false, ts: e.timestamp });
        break;
      case 'tool_start':
        if (!applyWorkflowTool(items, e.tool_name ?? '', e.tool_input)) {
          items.push({ kind: 'tool', name: e.tool_name ?? '', input: e.tool_input, done: false, ts: e.timestamp });
        }
        break;
      case 'tool_end': {
        const name = e.tool_name ?? '';
        if (!applyWorkflowTool(items, name, e.tool_input, e.tool_output, true)) {
          const open = lastOpenTool(items, name);
          if (open) Object.assign(open, { output: e.tool_output, done: true });
          else items.push({ kind: 'tool', name, input: e.tool_input, output: e.tool_output, done: true, ts: e.timestamp });
        }
        break;
      }
      case 'sub_agent_start':
        items.push({ kind: 'agent', id: e.sub_agent_id ?? '', task: e.text, role: e.role, ts: e.timestamp });
        break;
      case 'turn_error':
        items.push(errorItem(e.text ?? ''));
        break;
      case 'sub_agent_end': {
        const a = items.findLast((i): i is Extract<Item, { kind: 'agent' }> => i.kind === 'agent' && i.id === e.sub_agent_id);
        if (a) a.status = e.status ?? 'done';
        break;
      }
    }
  }
  // A tool the transcript shows starting but not ending is one the turn was
  // cut off in; it is not running now.
  for (const i of items) if (i.kind === 'tool' && !i.done) i.done = true;
  return items;
}

/** A turn's error as the timeline shows it, live or from the transcript. */
function errorItem(message: string): Item {
  const cancelled = /turn cancelled/.test(message);
  return { kind: 'error', text: cancelled ? 'Cancelled.' : message || 'Something went wrong.', cancelled };
}

function lastOpenTool(items: Item[], name: string) {
  return items.findLast((i): i is Extract<Item, { kind: 'tool' }> => i.kind === 'tool' && !i.done && i.name === name);
}

/** The streaming reply of the running turn, if one has started. */
function streamingReply(items: Item[]) {
  const last = items[items.length - 1];
  return last?.kind === 'reply' && last.streaming ? last : undefined;
}

/** A WebSocket event, as the server sends it: its payload's fields and type. */
export type WsEvent = { type: string } & Record<string, unknown>;

const str = (v: unknown) => (typeof v === 'string' ? v : '');

const num = (v: unknown) => (typeof v === 'number' ? v : 0);

/** A WebSocket event's timestamp as ISO, when it carries one (unix millis). */
const tsOf = (ev: WsEvent): string | undefined => (typeof ev.ts === 'number' && ev.ts > 0 ? new Date(ev.ts).toISOString() : undefined);

/** The timeline after one WebSocket event, with what the turn is doing and how full its context is. */
export function apply(chat: Chat, ev: WsEvent): Chat {
  const next = applyItems(chat, ev);
  let { stage, context, call } = chat;
  switch (ev.type) {
    case 'thinking':
      call = num(ev.llm_call_n) || undefined;
      break;
    case 'plan_start':
      stage = 'Planning';
      break;
    case 'plan_end':
      stage = undefined;
      break;
    case 'stage':
      stage = str(ev.text) || undefined;
      break;
    case 'context_update':
      context = { used: num(ev.context_used), budget: num(ev.context_budget) };
      break;
    case 'done':
    case 'error':
      stage = undefined;
      break;
  }
  return { ...next, stage, context, call };
}

/** The timeline's items after one WebSocket event. */
function applyItems(chat: Chat, ev: WsEvent): Chat {
  const items = [...chat.items];
  switch (ev.type) {
    case 'thinking':
      // A model call began: the previous call's reasoning is over.
      endThinking(items);
      return { ...chat, items, busy: true };
    case 'thinking_chunk': {
      // The first chunk of a call's reasoning opens its box; a provider that
      // streams none opens none.
      const i = items.findLastIndex((x) => x.kind === 'thinking' && !x.done);
      const t = i >= 0 ? (items[i] as Extract<Item, { kind: 'thinking' }>) : undefined;
      if (t) items[i] = { ...t, text: t.text + str(ev.text) };
      else items.push({ kind: 'thinking', step: chat.call ?? 0, text: str(ev.text), done: false });
      return { ...chat, items, busy: true };
    }
    case 'tool_start':
      endThinking(items);
      if (!applyWorkflowTool(items, str(ev.tool_name), ev.tool_input)) {
        items.push({ kind: 'tool', name: str(ev.tool_name), input: ev.tool_input, done: false, ts: tsOf(ev) });
      }
      return { items, busy: true };
    case 'tool_end': {
      const name = str(ev.tool_name);
      if (!applyWorkflowTool(items, name, ev.tool_input, ev.tool_output, true)) {
        const open = lastOpenTool(items, name);
        if (open) items[items.indexOf(open)] = { ...open, output: str(ev.tool_output), done: true };
        else items.push({ kind: 'tool', name, output: str(ev.tool_output), done: true, ts: tsOf(ev) });
      }
      return { items, busy: true };
    }
    case 'sub_agent_start':
      items.push({ kind: 'agent', id: str(ev.sub_agent_id), task: str(ev.task) || undefined, role: str(ev.role) || undefined, ts: tsOf(ev) });
      return { items, busy: true };
    case 'sub_agent_end': {
      const i = items.findLastIndex((x) => x.kind === 'agent' && x.id === ev.sub_agent_id);
      if (i >= 0) items[i] = { ...(items[i] as Extract<Item, { kind: 'agent' }>), status: str(ev.status) || 'done' };
      return { items, busy: true };
    }
    case 'response_chunk': {
      endThinking(items);
      const r = streamingReply(items);
      if (r) items[items.length - 1] = { ...r, text: r.text + str(ev.text) };
      else items.push({ kind: 'reply', text: str(ev.text), streaming: true });
      return { items, busy: true };
    }
    case 'response': {
      endThinking(items);
      const r = streamingReply(items);
      const reply: Item = { kind: 'reply', text: str(ev.text), streaming: false, ts: tsOf(ev) };
      if (r) items[items.length - 1] = reply;
      else items.push(reply);
      return { items, busy: chat.busy };
    }
    case 'done':
      return { items: settle(items), busy: false };
    case 'notice':
      items.push({ kind: 'notice', text: str(ev.text) });
      return { items, busy: chat.busy };
    case 'queued':
      items.push({ kind: 'notice', text: 'Queued: the session is mid-turn, so this message runs after it.' });
      return { items, busy: chat.busy };
    case 'error': {
      items.push(errorItem(str((ev.error as { message?: unknown } | undefined)?.message)));
      return { items: settle(items), busy: false };
    }
    case 'human_input_required':
      if (!items.some((i) => i.kind === 'question' && i.id === ev.request_id)) {
        items.push({
          kind: 'question',
          id: str(ev.request_id),
          question: str(ev.question),
          options: Array.isArray(ev.options) ? ev.options.map(String) : [],
          // Who asks, when it is not the conversation itself: a sub-agent at
          // an approval gate (spec/contracts/hitl.md R-HITL.8).
          ...(str(ev.origin) ? { origin: str(ev.origin) } : {}),
        });
      }
      return { items, busy: chat.busy };
  }
  return chat;
}

/** Ends what a finished turn left open: its streaming reply, its tools. */
/** Closes the reasoning box still streaming, if any: its call moved on. */
function endThinking(items: Item[]) {
  const i = items.findLastIndex((x) => x.kind === 'thinking' && !x.done);
  if (i >= 0) items[i] = { ...(items[i] as Extract<Item, { kind: 'thinking' }>), done: true };
}

function settle(items: Item[]): Item[] {
  return items.map((i) => {
    if (i.kind === 'thinking' && !i.done) return { ...i, done: true };
    if (i.kind === 'reply' && i.streaming) return { ...i, streaming: false };
    if (i.kind === 'tool' && !i.done) return { ...i, done: true };
    if (i.kind === 'user' && i.pending) return { ...i, pending: false };
    return i;
  });
}

/** The timeline with the operator's message added as it is sent. */
export function sent(chat: Chat, text: string): Chat {
  return { ...chat, items: [...chat.items, { kind: 'user', text, pending: true, ts: new Date().toISOString() }], busy: true };
}

/** The timeline with a question marked answered. */
export function answered(chat: Chat, id: string, answer: string): Chat {
  return {
    ...chat,
    items: chat.items.map((i) => (i.kind === 'question' && i.id === id ? { ...i, answered: answer } : i)),
  };
}

/**
 * The timeline once a turn is over: the transcript, which has the turn
 * numbers, plus what it does not have. The journal is written off the turn's
 * path, so a transcript read the moment a turn ends can lack some of that
 * turn — its reply is written last. Until the transcript has as many messages
 * and replies as the live view, the live view stays as it is and complete is
 * false, so the caller reads again. Notices, reasoning and open questions are
 * never in the transcript, and an error is not until its turn is journaled: each is
 * kept at the end of the turn it came in, so it stays in the conversation
 * after the next message is sent. A turn whose error the transcript already
 * has keeps that one instead.
 */
export function reconcile(history: Item[], live: Item[]): { items: Item[]; complete: boolean } {
  const count = (items: Item[], kind: 'user' | 'reply') =>
    items.filter((i) => i.kind === kind && (kind === 'user' || i.text !== '')).length;
  if (count(live, 'user') > count(history, 'user') || count(live, 'reply') > count(history, 'reply')) {
    return { items: live, complete: false };
  }
  // Each kept item, by how many of the operator's messages came before it.
  const kept = new Map<number, Item[]>();
  let users = 0;
  for (const i of live) {
    if (i.kind === 'user') users++;
    else if (i.kind === 'error' || i.kind === 'notice' || i.kind === 'thinking' || (i.kind === 'question' && !i.answered)) {
      kept.set(users, [...(kept.get(users) ?? []), i]);
    }
  }
  // The turns, by the same count, whose error the transcript has.
  const journaled = new Set<number>();
  users = 0;
  for (const i of history) {
    if (i.kind === 'user') users++;
    else if (i.kind === 'error') journaled.add(users);
  }
  // The reasoning goes where it streamed, under the message that started its
  // turn; the rest at the turn's end.
  const thinking = (n: number) => (kept.get(n) ?? []).filter((i) => i.kind === 'thinking');
  const keep = (n: number) =>
    (kept.get(n) ?? []).filter((i) => i.kind !== 'thinking' && (i.kind !== 'error' || !journaled.has(n)));
  const items: Item[] = [...thinking(0)];
  users = 0;
  for (const i of history) {
    if (i.kind === 'user') {
      items.push(...keep(users++), i, ...thinking(users));
      continue;
    }
    items.push(i);
  }
  items.push(...keep(users));
  return { items, complete: true };
}

/** Questions waiting for this conversation, as timeline items. */
export function pendingQuestions(qs: Schemas['Question'][], agentId: string): Extract<Item, { kind: 'question' }>[] {
  return qs
    .filter((q) => q.agent_id === agentId)
    .map((q) => ({ kind: 'question' as const, id: q.id, question: q.question, options: q.options ?? [] }));
}
