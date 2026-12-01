// v1.1: sign-in (DCR + PKCE + loopback) and reading my tasks through a real MCP client against a fake Service Gate.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ServiceGateAuth, SignInNeededError, SG_SCOPES } from '../../src/main/serviceGateAuth';
import { ServiceGateSync } from '../../src/main/serviceGateSync';
import { browserApproves, ME, startFakeServiceGate, type FakeServiceGate, type FakeTask } from '../helpers/fakeServiceGate';

const task = (id: string, over: Partial<FakeTask> = {}): FakeTask => ({
  id,
  title: `Task ${id}`,
  dueDate: '2026-12-06',
  priority: 'medium',
  status: 'open',
  owner: ME,
  project: { code: 'PRJ-0076', name: 'WSM' },
  ...over,
});
const secret = { encrypt: (s: string) => `enc:${Buffer.from(s).toString('base64')}`, decrypt: (s: string) => Buffer.from(s.slice(4), 'base64').toString() };
let port = 48100 + Math.floor(Math.random() * 500);

describe('Service Gate sign-in and sync', () => {
  let sg: FakeServiceGate;
  let dir: string;
  let opened: string[];
  let auth: ServiceGateAuth;
  let sync: ServiceGateSync;
  const logs: string[] = [];

  beforeEach(async () => {
    sg = await startFakeServiceGate([task('a'), task('b', { owner: { id: 'u-other', name: 'Someone' } }), task('c', { status: 'done' })]);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trsg-'));
    opened = [];
    port += 1;
    auth = new ServiceGateAuth({
      file: path.join(dir, 'auth.dat'),
      secret,
      port,
      openBrowser: async (url) => {
        opened.push(url);
        await browserApproves(url);
      },
    });
    sync = new ServiceGateSync({ url: () => sg.mcpUrl, auth, version: '1.1.0', log: (_l, m) => logs.push(m) });
  });
  afterEach(async () => {
    await sg.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('a background sync never opens the browser before I have signed in', async () => {
    await expect(sync.fetchMyTasks()).rejects.toBeInstanceOf(SignInNeededError);
    expect(opened).toEqual([]);
    expect(auth.isSignedIn()).toBe(false);
  });

  it('connect: signs in through the browser with read-only scopes, stores the token encrypted, finds the tasks tool', async () => {
    await expect(sync.connect()).resolves.toEqual({ tool: 'list_tasks' });
    expect(opened).toHaveLength(1);
    expect(new URL(opened[0]).searchParams.get('code_challenge_method')).toBe('S256');
    expect(sg.requestedScopes).toEqual([SG_SCOPES]);
    expect(auth.isSignedIn()).toBe(true);
    const raw = fs.readFileSync(path.join(dir, 'auth.dat'), 'utf8');
    expect(raw.startsWith('enc:')).toBe(true);
    expect(raw).not.toContain('token-1');
    expect(logs.some((l) => l.includes('list_tasks'))).toBe(true);
  });

  it('then syncs only my tasks, in pages, without calling any write tool and without the browser', async () => {
    await sync.connect();
    sg.tasks.push(...Array.from({ length: 120 }, (_, i) => task(`p${i}`)));
    const r = await sync.fetchMyTasks();
    expect(opened).toHaveLength(1);
    expect(r.tool).toBe('list_tasks');
    expect(r.me).toEqual({ id: ME.id, name: ME.name });
    expect(r.tasks.map((t) => t.id)).toContain('a');
    expect(r.tasks.map((t) => t.id)).not.toContain('b');
    expect(r.tasks).toHaveLength(1 + 1 + 120); // a, c (closed, still listed), p0..p119
    expect(sg.toolCalls).toEqual(['get_me', 'list_tasks:mine:1', 'list_tasks:mine:2']);
  });

  it('disconnect forgets the sign-in', async () => {
    await sync.connect();
    auth.clear();
    expect(auth.isSignedIn()).toBe(false);
    await expect(sync.fetchMyTasks()).rejects.toBeInstanceOf(SignInNeededError);
  });

  it('a refused or tampered redirect fails the sign-in', async () => {
    const a = new ServiceGateAuth({ file: path.join(dir, 'x.dat'), secret, port: port + 1000, openBrowser: async () => {} });
    a.interactive = true;
    await a.redirectToAuthorization(new URL(`${sg.url}/authorize?state=s1`));
    const waiting = a.waitForCode();
    const res = await fetch(`http://127.0.0.1:${port + 1000}/callback?code=x&state=WRONG`);
    expect(res.status).toBe(400);
    await expect(waiting).rejects.toThrow('Sign-in did not complete');
    await expect(a.waitForCode()).rejects.toThrow();
    expect(() => new ServiceGateAuth({ file: path.join(dir, 'y.dat'), secret, openBrowser: () => {} }).codeVerifier()).toThrow('No sign-in in progress');
  });
});
