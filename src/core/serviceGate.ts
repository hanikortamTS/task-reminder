/** Service Gate task sync — pure part (v1.1). Turns Service Gate tasks into Task Reminder tasks. */
import { randomUUID } from 'node:crypto';
import type { Task } from './types';
import { NOTES_MAX, TITLE_MAX } from './validation';

export interface RemoteTask {
  id: string;
  title: string;
  /** "YYYY-MM-DD" or an ISO instant, or null. */
  due: string | null;
  priority: string | null;
  status: string;
  project: string | null;
  ownerId: string | null;
  ownerName: string | null;
}

/** Statuses that mean the task needs no more work from Hani. */
const CLOSED = new Set(['done', 'closed', 'cancelled', 'canceled', 'resolved', 'completed']);
export const isClosed = (status: string) => CLOSED.has(status.toLowerCase().replace(/[\s-]+/g, '_'));

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' ? String(v) : null);
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/** Finds the task array in a tool result: a bare array, or the first array under a usual key. */
export function findTaskArray(payload: unknown, depth = 0): unknown[] | null {
  if (Array.isArray(payload)) return payload;
  const o = obj(payload);
  if (!o || depth > 3) return null;
  for (const k of ['items', 'tasks', 'actions', 'data', 'results', 'records', 'rows', 'value']) {
    const found = findTaskArray(o[k], depth + 1);
    if (found) return found;
  }
  return null;
}

/** Reads one Service Gate task leniently (field names seen in the PMS API, plus common variants). */
export function toRemoteTask(raw: unknown): RemoteTask | null {
  const o = obj(raw);
  if (!o) return null;
  const id = str(o.id) ?? str(o.taskId) ?? str(o.actionId);
  const title = str(o.title) ?? str(o.name) ?? str(o.subject);
  if (!id || !title) return null;
  const project = obj(o.project);
  const owner = obj(o.owner) ?? obj(o.assignee);
  const projectText = project
    ? [str(project.code), str(project.name)].filter(Boolean).join(' · ') || null
    : (str(o.projectCode) ?? str(o.projectName) ?? null);
  return {
    id,
    title,
    due: str(o.dueDate) ?? str(o.due) ?? str(o.due_date) ?? str(o.deadline) ?? null,
    priority: str(o.priority),
    status: str(o.status) ?? 'open',
    project: projectText,
    ownerId: owner ? str(owner.id) : (str(o.ownerId) ?? null),
    ownerName: owner ? str(owner.name) : (str(o.ownerName) ?? null),
  };
}

export function parseRemoteTasks(payload: unknown): RemoteTask[] {
  const arr = findTaskArray(payload) ?? [];
  return arr.map(toRemoteTask).filter((t): t is RemoteTask => t !== null);
}

/** Text content of a tool result → JSON value (Service Gate returns JSON text), else structuredContent. */
export function toolResultPayload(result: { content?: unknown; structuredContent?: unknown }, maxChars = 2_000_000): unknown {
  if (result.structuredContent !== undefined) return result.structuredContent;
  const parts = Array.isArray(result.content) ? result.content : [];
  for (const p of parts) {
    const t = obj(p);
    if (t?.type === 'text' && typeof t.text === 'string' && t.text.length <= maxChars) {
      try {
        return JSON.parse(t.text);
      } catch {
        /* not JSON, try the next part */
      }
    }
  }
  return null;
}

/** A date-only due ("2026-12-06") becomes that day at `hour`:00 local time; an instant is kept. */
export function dueToDeadline(due: string | null, hour = 17): string | null {
  if (!due) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(due);
  if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), hour, 0, 0, 0).toISOString();
  const t = Date.parse(due);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

const isPriority = (p: string | null) => !!p && ['high', 'critical', 'urgent', 'blocker'].includes(p.toLowerCase());

export interface ToolInfo {
  name: string;
  description?: string;
  inputSchema?: { properties?: Record<string, unknown> };
}

/** Picks the tool that lists tasks, never one that writes. Prefers a "my tasks" tool. */
export function pickTasksTool(tools: ToolInfo[]): ToolInfo | null {
  const writes = /(create|update|delete|remove|add|set|close|assign|escalate|write|post|comment)/i;
  const score = (t: ToolInfo) => {
    const n = t.name.toLowerCase();
    if (writes.test(n) || !/(task|action)/.test(n)) return -1;
    let s = 1;
    if (/(list|search|get|find|query)/.test(n)) s += 2;
    if (/(my|mine|assigned)/.test(n)) s += 3;
    const props = Object.keys(t.inputSchema?.properties ?? {});
    if (props.some((p) => /^(mine|my|assignedToMe|onlyMine)$/i.test(p))) s += 2;
    if (/(task|action)s?$/.test(n) || /tasks/.test(n)) s += 1;
    return s;
  };
  const ranked = tools.map((t) => ({ t, s: score(t) })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s);
  return ranked[0]?.t ?? null;
}

/** Arguments for the tasks tool: only my tasks, as many as one page allows, if the tool accepts these. */
export function tasksToolArgs(tool: ToolInfo, me: { id: string | null }): Record<string, unknown> {
  const props = tool.inputSchema?.properties ?? {};
  const args: Record<string, unknown> = {};
  for (const p of Object.keys(props)) {
    if (/^(mine|my|assignedToMe|onlyMine)$/i.test(p)) args[p] = true;
    else if (/^(owner|ownerId|assignee|assigneeId)$/i.test(p) && me.id) args[p] = me.id;
    else if (/^(size|limit|pageSize|top|max|maxResults)$/i.test(p)) args[p] = 100;
  }
  return args;
}

export interface MergeResult {
  tasks: Task[];
  added: number;
  updated: number;
  closed: number;
}

/**
 * Applies the Service Gate list to the local tasks (v1.1):
 * - new open remote task → new local task with the default reminders;
 * - known task → title, deadline, priority and project follow Service Gate; a changed due date resets the snooze
 *   and reopens a task Hani had ticked off locally;
 * - closed in Service Gate, or no longer in the list → done locally.
 * Tasks added in the app are never touched.
 */
export function mergeRemote(local: Task[], remote: RemoteTask[], defaultOffsets: number[], now = new Date()): MergeResult {
  const ts = now.toISOString();
  const byRemote = new Map(local.filter((t) => t.source).map((t) => [t.source!.remoteId, t]));
  const seen = new Set<string>();
  const out = local.map((t) => ({ ...t }));
  const index = new Map(out.map((t, i) => [t.id, i]));
  let added = 0;
  let updated = 0;
  let closed = 0;
  const close = (i: number) => {
    if (out[i].status === 'done') return;
    out[i] = { ...out[i], status: 'done', completedAt: ts, snoozedUntil: null, updatedAt: ts };
    closed++;
  };

  for (const r of remote) {
    seen.add(r.id);
    const title = r.title.slice(0, TITLE_MAX);
    const deadline = dueToDeadline(r.due);
    const notes = (r.project ? `Service Gate · ${r.project}` : 'Service Gate').slice(0, NOTES_MAX);
    const existing = byRemote.get(r.id);
    if (!existing) {
      if (isClosed(r.status)) continue;
      out.push({
        id: randomUUID(),
        title,
        deadline,
        notes,
        priority: isPriority(r.priority),
        reminderOffsets: [...defaultOffsets],
        status: 'open',
        snoozedUntil: null,
        firedReminders: [],
        createdAt: ts,
        updatedAt: ts,
        completedAt: null,
        source: { system: 'servicegate', remoteId: r.id, project: r.project, remoteStatus: r.status, remoteDue: r.due },
      });
      added++;
      continue;
    }
    const i = index.get(existing.id)!;
    const prev = out[i];
    if (isClosed(r.status)) {
      const before = closed;
      close(i);
      if (prev.source!.remoteStatus !== r.status) {
        out[i] = { ...out[i], source: { ...prev.source!, remoteStatus: r.status }, updatedAt: ts };
        if (closed === before) updated++;
      }
      continue;
    }
    const dueChanged = r.due !== prev.source!.remoteDue;
    const reopened = isClosed(prev.source!.remoteStatus);
    const next: Task = {
      ...prev,
      title,
      deadline: dueChanged ? deadline : prev.deadline,
      priority: isPriority(r.priority),
      notes: prev.notes.startsWith('Service Gate') ? notes : prev.notes,
      source: { system: 'servicegate', remoteId: r.id, project: r.project, remoteStatus: r.status, remoteDue: r.due },
    };
    if (dueChanged) next.snoozedUntil = null;
    if ((dueChanged || reopened) && prev.status === 'done') {
      next.status = 'open';
      next.completedAt = null;
    }
    const changed = JSON.stringify({ ...next, updatedAt: '' }) !== JSON.stringify({ ...prev, updatedAt: '' });
    if (changed) {
      out[i] = { ...next, updatedAt: ts };
      updated++;
    }
  }

  // Assigned elsewhere or deleted in Service Gate: nothing left for Hani to do.
  for (const [remoteId, t] of byRemote) if (!seen.has(remoteId)) close(index.get(t.id)!);

  return { tasks: out, added, updated, closed };
}

export const SYNC_FILE_MAX_BYTES = 2_000_000;

export class SyncFileError extends Error {
  readonly code = 'INVALID_SYNC_FILE';
}

/**
 * Reads the sync file a scheduled Claude task writes from the Service Gate connector:
 * `{ "source": "servicegate", "syncedAt": "<ISO>", "items": [ { id, title, dueDate, priority, status, project } ] }`.
 * The file holds only my tasks. Anything else is refused, so a wrong file never closes my tasks.
 */
export function readSyncFile(text: string): { tasks: RemoteTask[]; syncedAt: string | null } {
  if (text.length > SYNC_FILE_MAX_BYTES) throw new SyncFileError('The Service Gate sync file is too large.');
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new SyncFileError('The Service Gate sync file is not valid JSON.');
  }
  const o = obj(data);
  if (!o || o.source !== 'servicegate' || !Array.isArray(o.items)) throw new SyncFileError('This is not a Service Gate sync file.');
  const syncedAt = typeof o.syncedAt === 'string' && !Number.isNaN(Date.parse(o.syncedAt)) ? new Date(o.syncedAt).toISOString() : null;
  return { tasks: parseRemoteTasks(o.items), syncedAt };
}
