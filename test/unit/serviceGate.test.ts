// v1.1 Service Gate sync: parsing, tool choice, merge rules (pure core).
import { describe, it, expect } from 'vitest';
import { readSyncFile, SyncFileError, SYNC_FILE_MAX_BYTES, dueToDeadline, findTaskArray, isClosed, mergeRemote, parseRemoteTasks, pickTasksTool, tasksToolArgs, toolResultPayload, type RemoteTask } from '../../src/core/serviceGate';
import type { Task } from '../../src/core/types';

// Shape copied from the Service Gate PMS "My tasks" response (values shortened).
const pms = {
  items: [
    { id: 'b245', title: 'SME_CPI_Migration Plan', owner: { id: 'me', name: 'Hani Kortam' }, dueDate: '2026-11-06', priority: 'high', status: 'in_progress', project: { code: 'PRJ-0063', name: 'New_SAP_SME Bank Support' } },
    { id: '4da8', title: 'ZFI_ASSET_CHANGE ', owner: { id: 'me', name: 'Hani Kortam' }, dueDate: '2026-11-16', priority: 'medium', status: 'done', project: { code: 'PRJ-0070', name: 'NDF' } },
    { id: 'c456', title: 'Budget workflow', ownerId: 'me', due: null, priority: null, status: 'open', projectCode: 'PRJ-0080' },
    { title: 'no id' },
    'junk',
  ],
  totalPages: 1,
};
const R = (over: Partial<RemoteTask> = {}): RemoteTask => ({ id: 'r1', title: 'Remote', due: '2026-12-06', priority: 'medium', status: 'open', project: 'PRJ-0076 · WSM', ownerId: 'me', ownerName: 'Hani', ...over });
const NOW = new Date('2026-12-01T10:00:00Z');

describe('reading Service Gate results', () => {
  it('finds the task list under the usual keys and reads PMS fields', () => {
    expect(findTaskArray({ data: { tasks: [1] } })).toEqual([1]);
    expect(findTaskArray({ nothing: 1 })).toBeNull();
    expect(findTaskArray('x')).toBeNull();
    const t = parseRemoteTasks(pms);
    expect(t.map((x) => x.id)).toEqual(['b245', '4da8', 'c456']);
    expect(t[0]).toMatchObject({ title: 'SME_CPI_Migration Plan', due: '2026-11-06', priority: 'high', status: 'in_progress', project: 'PRJ-0063 · New_SAP_SME Bank Support', ownerId: 'me', ownerName: 'Hani Kortam' });
    expect(t[1].title).toBe('ZFI_ASSET_CHANGE');
    expect(t[2]).toMatchObject({ due: null, project: 'PRJ-0080', ownerId: 'me', ownerName: null });
    expect(parseRemoteTasks([{ taskId: 5, name: 'n', deadline: '2026-01-01T08:00:00Z' }])[0]).toMatchObject({ id: '5', title: 'n', status: 'open', project: null });
    expect(parseRemoteTasks([{ id: 'a', subject: 's', assignee: { id: 'x' }, project: {} }])[0]).toMatchObject({ project: null, ownerId: 'x', ownerName: null });
  });
  it('takes structured content first, then the first JSON text part', () => {
    expect(toolResultPayload({ structuredContent: { a: 1 } })).toEqual({ a: 1 });
    expect(toolResultPayload({ content: [{ type: 'text', text: 'hello' }, { type: 'text', text: '[1]' }] })).toEqual([1]);
    expect(toolResultPayload({ content: [{ type: 'text', text: 'x'.repeat(20) }] }, 10)).toBeNull();
    expect(toolResultPayload({})).toBeNull();
  });
  it('closed statuses', () => {
    for (const s of ['done', 'Closed', 'cancelled', 'resolved', 'Completed']) expect(isClosed(s)).toBe(true);
    for (const s of ['open', 'in_progress', 'Pending Client', 'on hold']) expect(isClosed(s)).toBe(false);
  });
  it('a due date becomes 17:00 local that day; instants are kept; junk is null', () => {
    const d = new Date(dueToDeadline('2026-12-06')!);
    expect([d.getFullYear(), d.getMonth(), d.getDate(), d.getHours()]).toEqual([2026, 11, 6, 17]);
    expect(dueToDeadline('2026-12-06T05:00:00Z')).toBe('2026-12-06T05:00:00.000Z');
    expect(dueToDeadline('soon')).toBeNull();
    expect(dueToDeadline(null)).toBeNull();
  });
});

describe('choosing the tool', () => {
  const tools = [
    { name: 'create_task' },
    { name: 'update_task' },
    { name: 'list_projects' },
    { name: 'search_tasks', inputSchema: { properties: { q: {} } } },
    { name: 'list_my_tasks', inputSchema: { properties: { size: {}, page: {} } } },
  ];
  it('prefers a read-only "my tasks" tool and never a write tool', () => {
    expect(pickTasksTool(tools)?.name).toBe('list_my_tasks');
    expect(pickTasksTool(tools.slice(0, 4))?.name).toBe('search_tasks');
    expect(pickTasksTool([{ name: 'actions_list', inputSchema: { properties: { mine: {} } } }, { name: 'tasks' }])?.name).toBe('actions_list');
    expect(pickTasksTool([{ name: 'create_task' }, { name: 'get_me' }])).toBeNull();
  });
  it('asks for my tasks and a big page when the tool allows', () => {
    expect(tasksToolArgs({ name: 't', inputSchema: { properties: { mine: {}, size: {}, status: {} } } }, { id: null })).toEqual({ mine: true, size: 100 });
    expect(tasksToolArgs({ name: 't', inputSchema: { properties: { ownerId: {}, limit: {} } } }, { id: 'me' })).toEqual({ ownerId: 'me', limit: 100 });
    expect(tasksToolArgs({ name: 't', inputSchema: { properties: { owner: {} } } }, { id: null })).toEqual({});
    expect(tasksToolArgs({ name: 't' }, { id: 'me' })).toEqual({});
  });
});

describe('merging into my list', () => {
  const first = mergeRemote([], [R(), R({ id: 'r2', status: 'done' }), R({ id: 'r3', priority: 'critical', project: null })], [60, 0], NOW);
  const byId = (ts: Task[], id: string) => ts.find((t) => t.source?.remoteId === id)!;

  it('adds open remote tasks with default reminders, skips closed ones', () => {
    expect(first).toMatchObject({ added: 2, updated: 0, closed: 0 });
    const t = byId(first.tasks, 'r1');
    expect(t).toMatchObject({ title: 'Remote', status: 'open', priority: false, reminderOffsets: [60, 0], notes: 'Service Gate · PRJ-0076 · WSM' });
    expect(t.source).toEqual({ system: 'servicegate', remoteId: 'r1', project: 'PRJ-0076 · WSM', remoteStatus: 'open', remoteDue: '2026-12-06' });
    expect(byId(first.tasks, 'r3')).toMatchObject({ priority: true, notes: 'Service Gate' });
  });

  it('nothing changed → nothing updated; my own tasks are never touched', () => {
    const mine: Task = { ...byId(first.tasks, 'r1'), id: 'local', source: undefined, title: 'Mine' };
    const again = mergeRemote([...first.tasks, mine], [R(), R({ id: 'r3', priority: 'critical', project: null })], [60, 0], NOW);
    expect(again).toMatchObject({ added: 0, updated: 0, closed: 0 });
    expect(again.tasks.find((t) => t.id === 'local')).toEqual(mine);
  });

  it('follows title and due date; a new due date clears the snooze and reopens a task I ticked off', () => {
    const local = first.tasks.map((t) => (t.source?.remoteId === 'r1' ? { ...t, status: 'done' as const, completedAt: NOW.toISOString(), snoozedUntil: 'x' } : t));
    const r = mergeRemote(local, [R({ title: 'Renamed', due: '2026-12-10' }), R({ id: 'r3', priority: 'critical', project: null })], [60, 0], NOW);
    expect(r.updated).toBe(1);
    const t = byId(r.tasks, 'r1');
    expect(t).toMatchObject({ title: 'Renamed', status: 'open', completedAt: null, snoozedUntil: null });
    expect(new Date(t.deadline!).getDate()).toBe(10);
  });

  it('keeps my local deadline and my done tick while Service Gate does not change the due date', () => {
    const local = first.tasks.map((t) => (t.source?.remoteId === 'r1' ? { ...t, deadline: '2026-12-05T06:00:00.000Z', status: 'done' as const, notes: 'my notes' } : t));
    const r = mergeRemote(local, [R({ priority: 'high' }), R({ id: 'r3', priority: 'critical', project: null })], [60, 0], NOW);
    expect(byId(r.tasks, 'r1')).toMatchObject({ deadline: '2026-12-05T06:00:00.000Z', status: 'done', notes: 'my notes', priority: true });
  });

  it('closed in Service Gate, or gone from my list → done here; reopened there → open here', () => {
    const r = mergeRemote(first.tasks, [R({ status: 'resolved' })], [60, 0], NOW);
    expect(r.closed).toBe(2);
    expect(byId(r.tasks, 'r1')).toMatchObject({ status: 'done', completedAt: NOW.toISOString() });
    expect(byId(r.tasks, 'r1').source!.remoteStatus).toBe('resolved');
    expect(byId(r.tasks, 'r3').status).toBe('done');
    const same = mergeRemote(r.tasks, [R({ status: 'resolved' })], [60, 0], NOW);
    expect(same).toMatchObject({ added: 0, updated: 0, closed: 0 });
    const changedClosed = mergeRemote(r.tasks, [R({ status: 'cancelled' })], [60, 0], NOW);
    expect(changedClosed).toMatchObject({ updated: 1, closed: 0 });
    const reopened = mergeRemote(r.tasks, [R({ status: 'open' })], [60, 0], NOW);
    expect(byId(reopened.tasks, 'r1').status).toBe('open');
  });
});

describe('sync file from the scheduled Claude task', () => {
  it('reads my tasks and the sync time', () => {
    const r = readSyncFile(JSON.stringify({ source: 'servicegate', syncedAt: '2026-12-02T10:00:00+03:00', items: pms.items }));
    expect(r.tasks.map((t) => t.id)).toEqual(['b245', '4da8', 'c456']);
    expect(r.syncedAt).toBe('2026-12-02T07:00:00.000Z');
    expect(readSyncFile('{"source":"servicegate","items":[]}')).toEqual({ tasks: [], syncedAt: null });
  });
  it('refuses anything that is not a Service Gate sync file, so a wrong file never closes my tasks', () => {
    expect(() => readSyncFile('nope')).toThrow(SyncFileError);
    expect(() => readSyncFile('{"items":[]}')).toThrow('not a Service Gate sync file');
    expect(() => readSyncFile('{"source":"servicegate","items":{}}')).toThrow('not a Service Gate sync file');
    expect(() => readSyncFile('[]')).toThrow('not a Service Gate sync file');
    expect(() => readSyncFile(' '.repeat(SYNC_FILE_MAX_BYTES + 1))).toThrow('too large');
  });
});
