// Ported from internal/memory/related.go.
//
// The Store methods hang on the class from db.ts by interface merging and
// prototype assignment (the sqldb/browse.ts pattern). better-sqlite3 is
// synchronous, so these are synchronous and throw on error where Go returns
// error.
import { Store } from "./db.js";
import { nowText } from "./time.js";
import { patchClass } from "../util/patch.js";

// RelatedSession is a link from one session to a topically-similar prior
// session, with the similarity score that produced it. Wire type: the json tag
// names. score is a Go float32 — Math.fround-ed on read, as database/sql's
// float64→float32 scan conversion rounds.
export interface RelatedSession {
  related_agent_id: string;
  score: number;
  updated_at: string;
}

declare module "./db.js" {
  interface Store {
    // RelatedSessionAdd records (or refreshes) a link agentID → relatedAgentID
    // with score. Self-links are ignored.
    relatedSessionAdd(agentID: string, relatedAgentID: string, score: number): void;
    // RelatedSessions returns the sessions linked to agentID, most similar
    // first (null when none, as a Go nil slice).
    relatedSessions(agentID: string): RelatedSession[] | null;
  }
}

// RelatedSessionAdd records (or refreshes) a link agentID → relatedAgentID with
// score. Self-links are ignored. The latest write wins per pair (upsert), so an
// at-least-once redelivery of the same event is idempotent.
patchClass(() => Store, "relatedSessionAdd", function (this: Store, agentID: string, relatedAgentID: string, score: number): void {
  if (agentID === "" || relatedAgentID === "" || agentID === relatedAgentID) {
    return;
  }
  this.db.exec(
    `INSERT INTO related_sessions(agent_id, related_agent_id, score, updated_at)
		 VALUES(?, ?, ?, ?)
		 ON CONFLICT (agent_id, related_agent_id)
		 DO UPDATE SET score = EXCLUDED.score, updated_at = EXCLUDED.updated_at`,
    agentID,
    relatedAgentID,
    score,
    nowText(),
  );
});

// RelatedSessions returns the sessions linked to agentID, most similar first.
patchClass(() => Store, "relatedSessions", function (this: Store, agentID: string): RelatedSession[] | null {
  const rows = this.db.query(
    `SELECT related_agent_id, score, updated_at
		 FROM related_sessions WHERE agent_id = ? ORDER BY score DESC`,
    agentID,
  );
  let out: RelatedSession[] | null = null;
  while (rows.next()) {
    const [relatedAgentID, score, updatedAt] = rows.scan() as [string, number, string];
    (out ??= []).push({ related_agent_id: relatedAgentID, score: Math.fround(score), updated_at: updatedAt });
  }
  const err = rows.err();
  rows.close();
  if (err) throw err;
  return out;
});
