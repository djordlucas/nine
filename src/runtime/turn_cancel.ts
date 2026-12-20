import * as protocol from "../protocol/index.js";
import { Daemon, type MsgEncoder } from "./daemon.js";
import { resolveID } from "./handlers.js";
import { sessionKnown } from "./handlers_operator.js";

// Outcomes of turn_cancel, in the reply's text.
export const TurnCancelled = "cancelled";
export const TurnIdle = "idle";

// handleTurnCancel cancels the turn agentID is running. Unlike session_stop it
// leaves the session as it was: loaded, with its history and checkpoint. The
// turn's own connection, and every watcher, receive its outcome: an error
// "turn cancelled".
export async function handleTurnCancel(d: Daemon, enc: MsgEncoder, agentID: string): Promise<void> {
  const id = resolveID(d, agentID);
  const w = d.sessions[id];
  if (w !== undefined) {
    let outcome = TurnIdle;
    if (w.cancel()) {
      outcome = TurnCancelled;
    }
    enc.encode(protocol.newTextMsg(protocol.TypeTurnCancel, outcome));
    return;
  }
  // Not loaded, so not running a turn; say whether it exists at all.
  if (d.store !== null && (await sessionKnown(d, id, 0))) {
    enc.encode(protocol.newTextMsg(protocol.TypeTurnCancel, TurnIdle));
    return;
  }
  enc.encode(protocol.newErrorMsg(`session ${agentID} not found`));
}
