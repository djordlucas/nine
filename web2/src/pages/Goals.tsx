import { useState } from 'preact/hooks';
import { api, errorMessage, get, type Schemas } from '../api/client';
import { ago } from '../format';
import { useLive } from '../live';
import { ask } from '../components/Confirm';
import { Loading } from '../components/Loading';
import detail from '../components/Detail.module.css';
import { Icon } from '../components/Icon';
import styles from './Goals.module.css';

type GoalInfo = Schemas['GoalInfo'];

const GOAL_STATUSES = ['active', 'paused', 'done', 'archived'] as const;

/**
 * Goals (adr/goal-sessions.md): what the daemon is working toward. A top-level
 * goal gets its own session and pursue process (visible in the Agents roster);
 * here the operator creates them, sets their cadence and status, and retires
 * them. Lives in the Agents section: a goal is something the runtime runs.
 */
export function GoalsView() {
  const [changed, setChanged] = useState(0);
  const [description, setDescription] = useState('');
  const [schedule, setSchedule] = useState('');
  const [role, setRole] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The goal being edited, if any: its row swaps for an edit form.
  const [editing, setEditing] = useState<GoalInfo | null>(null);
  const [editDesc, setEditDesc] = useState('');
  const [editSchedule, setEditSchedule] = useState('');
  const [editRole, setEditRole] = useState('');
  const { data, error: loadError } = useLive(
    async () => (await get(api.GET('/goals', { params: { query: { limit: 200 } } }), 'goals')).data ?? [],
    ['goal_created', 'goal_updated', 'goal_deleted', 'goal_status'],
    `${changed}`,
  );
  const goals = [...(data ?? [])].sort((a, b) => (b.updated_at ?? '').localeCompare(a.updated_at ?? ''));
  // The role registry for the form's picker, and each goal's pursue process
  // role (the process id is `goal:<id>`), shown on the row.
  const roles = useLive(async () => (await get(api.GET('/roles'), 'the role registry')).data ?? [], ['role_*']);
  const procs = useLive(
    async () => (await get(api.GET('/processes', { params: { query: { limit: 1000 } } }), 'processes')).data ?? [],
    ['process_*', 'standing_*'],
  );
  const roleOf = (g: GoalInfo): string => procs.data?.find((p) => p.id === `goal:${g.id}`)?.role ?? '';

  const create = async (e: Event) => {
    e.preventDefault();
    const d = description.trim();
    if (!d) return;
    setBusy(true);
    setError(null);
    const { error: err } = await api.POST('/goals', {
      body: { description: d, ...(schedule.trim() ? { schedule: schedule.trim() } : {}), ...(role ? { role } : {}) },
    });
    setBusy(false);
    if (err) {
      setError(errorMessage(err, 'Could not create the goal.'));
      return;
    }
    setDescription('');
    setSchedule('');
    setRole('');
    setChanged((n) => n + 1);
  };
  const setStatus = async (g: GoalInfo, status: (typeof GOAL_STATUSES)[number]) => {
    setBusy(true);
    const { error: err } = await api.POST('/goals/{id}/status', { params: { path: { id: g.id! } }, body: { status } });
    setBusy(false);
    if (err) setError(errorMessage(err, 'Could not change the goal status.'));
    else setChanged((n) => n + 1);
  };
  const startEdit = (g: GoalInfo) => {
    setEditing(g);
    setEditDesc(g.description ?? '');
    setEditSchedule(g.schedule ?? '');
    setEditRole(roleOf(g));
  };
  const saveEdit = async (e: Event) => {
    e.preventDefault();
    if (!editing?.id) return;
    const d = editDesc.trim();
    if (!d) return;
    setBusy(true);
    setError(null);
    const { error: err } = await api.PATCH('/goals/{id}', {
      params: { path: { id: editing.id } },
      body: { description: d, schedule: editSchedule.trim(), role: editRole },
    });
    setBusy(false);
    if (err) {
      setError(errorMessage(err, 'Could not update the goal.'));
      return;
    }
    setEditing(null);
    setChanged((n) => n + 1);
  };
  const remove = async (g: GoalInfo) => {
    if (!(await ask({ title: 'Delete this goal?', message: g.description ?? '', confirm: 'Delete', danger: true }))) return;
    setBusy(true);
    const { error: err } = await api.DELETE('/goals/{id}', { params: { path: { id: g.id! } } });
    setBusy(false);
    if (err) setError(errorMessage(err, 'Could not delete the goal.'));
    else setChanged((n) => n + 1);
  };

  return (
    <section class={`card ${styles.goals}`} aria-labelledby="goals-h">
      <h2 id="goals-h" class={styles.title}>
        Goals
      </h2>
      <p class="muted">
        What Nine is working toward. A goal gets its own agent session (see it in the Agents roster); a schedule makes it
        recurring — a duration like <code>24h</code> or <code>90m</code>, or a cron expression like <code>0 8 * * *</code>.
      </p>
      <form class={styles.goalForm} onSubmit={(e) => void create(e)} aria-label="New goal">
        <input
          class="input"
          type="text"
          aria-label="Goal description"
          placeholder="e.g. Keep the runbooks up to date"
          value={description}
          onInput={(e) => setDescription((e.target as HTMLInputElement).value)}
        />
        <input
          class="input"
          type="text"
          aria-label="Schedule (optional)"
          placeholder="Schedule, optional: 24h or 0 8 * * *"
          value={schedule}
          onInput={(e) => setSchedule((e.target as HTMLInputElement).value)}
        />
        <select class="input" aria-label="Role that works the goal" value={role} onChange={(e) => setRole((e.target as HTMLSelectElement).value)}>
          <option value="">default pursue role</option>
          {(roles.data ?? []).map((r) => (
            <option key={r.name} value={r.name}>
              {r.name}
              {r.description ? ` — ${r.description}` : ''}
            </option>
          ))}
        </select>
        <button type="submit" class={`${detail.action} ${detail.primary}`} disabled={busy || !description.trim()}>
          Add goal
        </button>
      </form>
      {error && <p class="error">{error}</p>}
      {loadError && <p class="error">{loadError}</p>}
      {!data && !loadError && <Loading />}
      {data && goals.length === 0 && <p class="empty">No goals yet. Add one above.</p>}
      {goals.length > 0 && (
        <ul class={styles.goalList}>
          {goals.map((g) =>
            editing?.id === g.id ? (
              <li key={g.id} class={styles.goalRow}>
                <form class={styles.goalForm} onSubmit={(e) => void saveEdit(e)} aria-label="Edit goal">
                  <input class="input" type="text" aria-label="Goal description" value={editDesc} onInput={(e) => setEditDesc((e.target as HTMLInputElement).value)} />
                  <input class="input" type="text" aria-label="Schedule (optional)" placeholder="Schedule, optional: 24h or 0 8 * * *" value={editSchedule} onInput={(e) => setEditSchedule((e.target as HTMLInputElement).value)} />
                  <select class="input" aria-label="Role that works the goal" value={editRole} onChange={(e) => setEditRole((e.target as HTMLSelectElement).value)}>
                    <option value="">default pursue role</option>
                    {(roles.data ?? []).map((r) => (
                      <option key={r.name} value={r.name}>
                        {r.name}
                        {r.description ? ` — ${r.description}` : ''}
                      </option>
                    ))}
                  </select>
                  <button type="submit" class={`${detail.action} ${detail.primary}`} disabled={busy || !editDesc.trim()}>
                    Save
                  </button>
                  <button type="button" class={`${detail.action} ${detail.secondary}`} disabled={busy} onClick={() => setEditing(null)}>
                    Cancel
                  </button>
                </form>
              </li>
            ) : (
              <li key={g.id} class={styles.goalRow}>
                <div class={styles.goalMain}>
                  <span class={`${styles.goalStatus} ${styles[`status_${g.status ?? 'active'}`] ?? ''}`}>{g.status ?? 'active'}</span>
                  <span class={styles.goalDesc}>{g.description}</span>
                  {roleOf(g) && <span class="muted">as {roleOf(g)}</span>}
                  {g.schedule && <span class="muted">every {g.schedule}</span>}
                  {g.updated_at && <span class="muted">{ago(g.updated_at)}</span>}
                </div>
                <div class={detail.actions}>
                  {GOAL_STATUSES.filter((s) => s !== g.status).map((s) => (
                    <button key={s} type="button" class={`${detail.action} ${detail.secondary}`} disabled={busy} onClick={() => void setStatus(g, s)}>
                      {s === 'done' ? 'Mark done' : s === 'archived' ? 'Archive' : s === 'paused' ? 'Pause' : 'Resume'}
                    </button>
                  ))}
                  <button type="button" class={`${detail.action} ${detail.iconAction}`} disabled={busy} aria-label="Edit goal" title="Edit goal" onClick={() => startEdit(g)}>
                    <Icon name="pencil" size={16} />
                  </button>
                  <button type="button" class={`${detail.action} ${detail.iconAction} ${detail.danger}`} disabled={busy} aria-label="Delete goal" title="Delete goal" onClick={() => void remove(g)}>
                    <Icon name="trash" size={16} />
                  </button>
                </div>
              </li>
            ),
          )}
        </ul>
      )}
    </section>
  );
}
