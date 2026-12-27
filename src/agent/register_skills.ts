// Port of internal/agent/register_skills.go.

import type * as llm from "../llm/index.js";
import { schema } from "../plugin/contract.js";
import type { Embedder } from "../embed/embedder.js";
import type { Store } from "../memory/db.js";
import { Skill, SkillSourceAgent, skillSourceImmutable } from "../memory/skills.js";
import type { Dispatcher } from "./dispatcher.js";
import { decodeArgs, errMsg } from "./workspace.js";

export const skillToolDefs: llm.ToolDef[] = [
  {
    name: "skill_list",
    displayName: "List Skills",
    description: "List all available skills with their names, descriptions, and tags.",
    input_schema: schema(`{"type":"object","properties":{}}`),
  },
  {
    name: "skill_read",
    displayName: "Read Skill",
    description: "Read the full content of a skill by name.",
    input_schema: schema(`{"type":"object","required":["name"],"properties":{"name":{"type":"string"}}}`),
  },
  {
    name: "skill_search",
    displayName: "Search Skills",
    description:
      "Semantically search available skills by a natural-language query, returning the most relevant skill names and descriptions. Use this to find a skill when you do not know its exact name or when the task changes; then skill_read the one you want.",
    input_schema: schema(
      `{"type":"object","required":["query"],"properties":{"query":{"type":"string"},"top_k":{"type":"integer","description":"Number of results (default 5)"}}}`,
    ),
  },
  {
    name: "skill_write",
    displayName: "Write Skill",
    description:
      "Create or replace one of your own skills (a markdown how-to note). Built-in skills are read-only and cannot be overwritten.",
    input_schema: schema(
      `{"type":"object","required":["name","description","content"],"properties":{"name":{"type":"string"},"description":{"type":"string"},"tags":{"type":"array","items":{"type":"string"}},"content":{"type":"string"}}}`,
    ),
  },
  {
    name: "skill_modify",
    displayName: "Modify Skill",
    description:
      "Update one of your own skills, replacing description, tags, and/or content as provided. Built-in skills cannot be modified.",
    input_schema: schema(
      `{"type":"object","required":["name"],"properties":{"name":{"type":"string"},"description":{"type":"string"},"tags":{"type":"array","items":{"type":"string"}},"content":{"type":"string"}}}`,
    ),
  },
];

/**
 * RegisterSkillTools registers the core-intercepted skill_list/read/write/modify
 * handlers into d, backed by the memory store. File-backed skills — built-in and
 * user (both boot-seeded, see SkillSourceImmutable) — are immutable:
 * skill_write refuses to overwrite one and skill_modify refuses to change one.
 * When embedder is non-null, write/modify also (re-)embed the skill's
 * description into the "skills" vector namespace so it is semantically retrievable.
 *
 * allow, when non-null, scopes the read side (list/search/read) to those skill
 * names — a session run from a stored agent sees only the agent's skills
 * (adr/agents-concept.md A3). Writes are agent-scoped
 * (adr/agent-db-consolidation.md §3): the store is the session's agent
 * database, so a skill_write lands in that agent's database and no other's.
 */
export function registerSkillTools(d: Dispatcher, store: Store, embedder: Embedder | null, allow: string[] | null): void {
  let allowSet: Set<string> | null = null;
  if (allow !== null) {
    allowSet = new Set(allow);
  }
  const allowed = (name: string): boolean => allowSet === null || allowSet.has(name);

  const embedSkill = async (name: string, description: string): Promise<void> => {
    if (embedder === null || description === "") {
      return;
    }
    let vec: number[];
    try {
      vec = await embedder.embed(undefined, description);
    } catch {
      return;
    }
    try {
      store.vectorStore("skills:" + name, "skills", name, vec); //nolint:errcheck
    } catch {
      //nolint:errcheck
    }
  };

  // skill_search ranks the "skills" vector namespace against a model-supplied
  // query (embedSkill and the boot seed keep that namespace current). Gated on
  // an embedder, like the memory semantic tools: without one there is nothing
  // to rank against, and the builder omits the def from the advertised set.
  if (embedder !== null) {
    d.handlers["skill_search"] = async (_signal, args) => {
      const req = decodeArgs<{ query: string; top_k?: number }>(args);
      if (req === null) {
        throw new Error("skill_search: json: cannot unmarshal value into Go value of type struct");
      }
      if ((req.query ?? "") === "") {
        throw new Error("skill_search: query is required");
      }
      let topK = req.top_k ?? 0;
      if (topK <= 0) {
        topK = 5;
      }
      let vec: number[];
      try {
        vec = await embedder.embed(undefined, req.query ?? "");
      } catch (err) {
        throw new Error(`embed: ${errMsg(err)}`, { cause: err });
      }
      let results;
      try {
        results = store.vectorQuery("skills", vec, topK);
      } catch (err) {
        throw new Error(`vector query: ${errMsg(err)}`, { cause: err });
      }
      interface hit {
        name: string;
        description: string;
        score: number;
      }
      const hits: hit[] = [];
      for (const r of results ?? []) {
        if (!allowed(r.key)) {
          continue;
        }
        const h: hit = { name: r.key, description: "", score: r.score };
        const [sk, found] = store.skillGet(r.key);
        if (found) {
          h.description = sk.description;
        }
        hits.push(h);
      }
      return JSON.stringify({ results: hits });
    };
  }

  d.handlers["skill_list"] = () => {
    if (allowSet === null) {
      return store.skillListJSON();
    }
    const skills = store.skillList() ?? [];
    const out: Skill[] = [];
    for (const sk of skills) {
      if (allowed(sk.name)) {
        sk.content = "";
        out.push(sk);
      }
    }
    return JSON.stringify(out);
  };

  d.handlers["skill_read"] = (_signal, args) => {
    const req = decodeArgs<{ name: string }>(args);
    if (req === null) {
      throw new Error("skill_read: json: cannot unmarshal value into Go value of type struct");
    }
    const name = req.name ?? "";
    if (!allowed(name)) {
      throw new Error(`skill ${JSON.stringify(name)} not found`);
    }
    const [sk, found] = store.skillGet(name);
    if (!found) {
      throw new Error(`skill ${JSON.stringify(name)} not found`);
    }
    return sk.content ?? "";
  };

  d.handlers["skill_write"] = async (_signal, args) => {
    const req = decodeArgs<{ name: string; description: string; tags?: string[]; content: string }>(args);
    if (req === null) {
      throw new Error("skill_write: json: cannot unmarshal value into Go value of type struct");
    }
    const name = req.name ?? "";
    if (name === "") {
      throw new Error("skill_write: name is required");
    }
    const [existing, found] = store.skillGet(name);
    if (found && skillSourceImmutable(existing.source)) {
      throw new Error(
        `skill ${JSON.stringify(name)} is a ${existing.source} skill and cannot be overwritten; it is owned by its source file`,
      );
    }
    store.skillUpsert({
      name,
      description: req.description ?? "",
      tags: req.tags ?? null,
      content: req.content ?? "",
      source: SkillSourceAgent,
    } as Skill);
    await embedSkill(name, req.description ?? "");
    return "ok";
  };

  d.handlers["skill_modify"] = async (_signal, args) => {
    const req = decodeArgs<{ name: string; description?: string; tags?: string[]; content?: string }>(args);
    if (req === null) {
      throw new Error("skill_modify: json: cannot unmarshal value into Go value of type struct");
    }
    const name = req.name ?? "";
    const [existing, found] = store.skillGet(name);
    if (!found) {
      throw new Error(`skill ${JSON.stringify(name)} not found`);
    }
    if (skillSourceImmutable(existing.source)) {
      throw new Error(
        `skill ${JSON.stringify(name)} is a ${existing.source} skill and cannot be modified; it is owned by its source file`,
      );
    }
    // Merge: keep existing values where new ones are not provided.
    if ((req.description ?? "") !== "") {
      existing.description = req.description!;
    }
    if (req.tags !== undefined && req.tags !== null && req.tags.length > 0) {
      existing.tags = req.tags;
    }
    if ((req.content ?? "") !== "") {
      existing.content = req.content!;
    }
    existing.source = SkillSourceAgent;
    store.skillUpsert(existing);
    await embedSkill(existing.name, existing.description);
    return "ok";
  };
}

