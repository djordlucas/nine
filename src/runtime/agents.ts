import type { Loop } from "../agent/loop.js";
import type { RoleInfo } from "../agent/register_roles.js";
import type { LoopFactory, NotifStore, RoleParams } from "./daemon.js";
import { EventAgentCompletes, EventGoalStalls, type Event, type Supervisor } from "./supervisor.js";
import type { StallConfig } from "./agent_worker.js";

// Agent decides what a session is: its persona, tools and context, and what
// follows each turn (adr/agent-boundary.md). The daemon owns conversations,
// their workers, checkpoints and the journal, and asks the agent for each
// session it creates or resumes.
export interface Agent {
  // newSession builds the loop for conversation id and the hooks its worker
  // runs around turns. It is called once per new conversation and once per
  // resume from a checkpoint.
  newSession(id: string, p: RoleParams): Session;
  // roles lists the role registry (adr/orchestrator-board.md §2.2.1); null or
  // empty means no role listing/validation beyond the default.
  roles(): RoleInfo[] | null;
}

// Session is what an agent hands the daemon for one conversation.
export interface Session {
  loop: Loop;
  // stall fires onStall after limit consecutive turns without a tool call.
  // The zero value detects nothing.
  stall: StallConfig;
  // notifications returns the texts to prepend to the conversation's next
  // user turn. Null prepends nothing.
  notifications: ((id: string) => Promise<string[]>) | null;
  // onComplete runs after each completed turn. Null does nothing.
  onComplete: ((id: string) => void) | null;
}

// supervisorStallLimit is how many consecutive turns without a tool call count
// as a stall.
export const supervisorStallLimit = 5;

// InternalAgent is Nine's own agent: sessions built by the role-aware loop
// factory, with the notification feed and the supervisor around their turns.
export class InternalAgent implements Agent {
  // build creates the loop for a session; the agent builder's BuildForRole
  // in production.
  build: LoopFactory | null = null;
  // roleInfos lists the role registry (adr/orchestrator-board.md §2.2.1) for
  // the roles_list verb and for validating a conversation's requested role.
  // Null leaves both to the defaults.
  roleInfos: (() => RoleInfo[]) | null = null;
  // notifications feeds the "[Notifications]" block prepended to a user
  // turn. Null disables it.
  notifications: NotifStore | null = null;
  // supervisor receives stall and turn-completion events. Null disables both.
  supervisor: Supervisor | null = null;
  // stall overrides the supervisor's stall detection when its Limit is set.
  stall: StallConfig = { limit: 0, onStall: null };

  // Roles returns the registry the Roles hook was wired with, or null.
  roles(): RoleInfo[] | null {
    if (this.roleInfos === null) {
      return null;
    }
    return this.roleInfos();
  }

  // NewSession implements Agent.
  newSession(id: string, p: RoleParams): Session {
    // LoopFactory's return is a union (daemon.ts); the builder's factory is
    // synchronous, so the loop is ready here.
    const s: Session = { loop: this.build!(id, p) as Loop, stall: this.stall, notifications: null, onComplete: null };
    if (this.notifications !== null) {
      const notif = this.notifications;
      s.notifications = (id) => notif.fetch(id);
    }
    const sup = this.supervisor;
    if (sup !== null) {
      // Only a goal session stalls: five turns without a tool call is a
      // pursuit going nowhere, and pauses its goal. A conversation or a
      // reflection that answers in words is doing what it is for.
      if (s.stall.limit === 0 && p.ownsGoal === true) {
        s.stall = {
          limit: supervisorStallLimit,
          onStall: (agentID: string) => {
            sup.post({ kind: EventGoalStalls, agentID } as Event);
          },
        };
      }
      s.onComplete = (agentID: string) => {
        sup.post({ kind: EventAgentCompletes, agentID } as Event);
      };
    }
    return s;
  }
}
