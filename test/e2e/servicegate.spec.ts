/** v1.1 end-to-end: connect Service Gate from Settings, sign in, sync my tasks, follow changes. */
import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { browserApproves, ME, startFakeServiceGate, type FakeServiceGate, type FakeTask } from '../helpers/fakeServiceGate';

const ROOT = path.join(__dirname, '..', '..');
let dataDir: string;
let app: ElectronApplication | undefined;
let sg: FakeServiceGate;
const port = 48700 + Math.floor(Math.random() * 200);

const task = (id: string, over: Partial<FakeTask> = {}): FakeTask => ({
  id,
  title: `SG task ${id}`,
  dueDate: '2030-12-06',
  priority: 'medium',
  status: 'open',
  owner: ME,
  project: { code: 'PRJ-0076', name: 'WSM' },
  ...over,
});

async function launch(): Promise<Page> {
  app = await electron.launch({
    args: ['--no-sandbox', ROOT],
    env: { ...process.env, TASKREMINDER_E2E: '1', TASKREMINDER_DATA_DIR: dataDir, TASKREMINDER_SG_URL: sg.mcpUrl, TASKREMINDER_SG_PORT: String(port) },
  });
  const page = await app.firstWindow();
  await page.waitForSelector('[data-testid="quickadd-input"]');
  return page;
}
const authUrl = () => app!.evaluate(() => (globalThis as unknown as { __taskReminderTest: { sgAuthUrl(): string | null } }).__taskReminderTest.sgAuthUrl());
const rows = (page: Page) => page.locator('[data-testid="task-row"]');

test.beforeEach(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-e2e-sg-'));
  sg = await startFakeServiceGate([task('a', { title: 'PO 9200000071 items 70 and 90' }), task('b', { owner: { id: 'u-x', name: 'Other' } }), task('c', { status: 'done' })]);
});
test.afterEach(async () => {
  if (app) {
    const proc = app.process();
    const exited = proc.exitCode !== null ? Promise.resolve() : new Promise<void>((r) => proc.once('exit', () => r()));
    await app.evaluate(({ app: e }) => e.exit(0)).catch(() => undefined);
    await exited;
  }
  app = undefined;
  await sg.close();
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

test('v1.1: Connect Service Gate → sign in → my open tasks appear with an SG tag; nothing is written to Service Gate', async () => {
  const page = await launch();
  await page.getByTestId('nav-settings').click();
  await page.getByTestId('sg-connect').click();
  await expect(page.getByTestId('sg-connect')).toHaveText('Waiting for sign-in in your browser…');
  await expect.poll(authUrl).not.toBeNull();
  await browserApproves((await authUrl())!);
  await expect(page.getByTestId('sg-state')).toContainText('Connected. 1 open task from Service Gate.');

  await page.getByTestId('nav-upcoming').click();
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page).first()).toContainText('PO 9200000071 items 70 and 90');
  await expect(rows(page).first().getByTestId('sg-tag')).toHaveText('SG · PRJ-0076');
  expect(sg.toolCalls).not.toContain('create_task');

  // Changes in Service Gate arrive with "Sync now": a new task, and the old one closed.
  sg.tasks = [task('a', { status: 'done' }), task('d', { title: 'Budget transfer workflow', priority: 'high' })];
  await page.getByTestId('nav-settings').click();
  await page.getByTestId('sg-sync').click();
  await expect(page.getByTestId('sg-state')).toContainText('1 open task');
  await page.getByTestId('nav-upcoming').click();
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page).first()).toContainText('Budget transfer workflow');
  await page.getByTestId('nav-done').click();
  await expect(rows(page).first()).toContainText('PO 9200000071 items 70 and 90');

  // The token is stored encrypted or at least never in tasks.json / settings.json.
  expect(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8')).not.toContain('token-1');
  expect(fs.readFileSync(path.join(dataDir, 'tasks.json'), 'utf8')).not.toContain('token-1');

  // Disconnect keeps the tasks but stops syncing.
  await page.getByTestId('nav-settings').click();
  await page.getByTestId('sg-disconnect').click();
  await expect(page.getByTestId('sg-connect')).toBeVisible();
  expect(fs.existsSync(path.join(dataDir, 'servicegate-auth.dat'))).toBe(false);
});

test('v1.1: a failed sign-in shows a message and leaves sync off', async () => {
  const page = await launch();
  await page.getByTestId('nav-settings').click();
  await page.getByTestId('sg-connect').click();
  await expect.poll(authUrl).not.toBeNull();
  await fetch(`http://127.0.0.1:${port}/callback?error=access_denied`);
  await expect(page.getByTestId('sg-error')).toContainText('Service Gate refused the sign-in (access_denied)');
  await expect(page.getByTestId('sg-connect')).toBeVisible();
});

test('v1.1: sync file from the scheduled Claude task: pick it once, changes are picked up, a wrong file is refused', async () => {
  const file = path.join(dataDir, 'servicegate-tasks.json');
  const write = (items: FakeTask[]) => fs.writeFileSync(file, JSON.stringify({ source: 'servicegate', syncedAt: new Date().toISOString(), items }));
  const setDialog = (p: string) => app!.evaluate((_e, a) => ((globalThis as Record<string, unknown>).__nextDialogPath = a), p);
  write([task('a', { title: 'F110 ABAP Enhancements' }), task('c', { status: 'done' })]);
  const page = await launch();
  await page.getByTestId('nav-settings').click();

  const bad = path.join(dataDir, 'bad.json');
  fs.writeFileSync(bad, '{"items":[]}');
  await setDialog(bad);
  await page.getByTestId('sg-use-file').click();
  await expect(page.getByTestId('sg-error')).toContainText('not a Service Gate sync file');

  await setDialog(file);
  await page.getByTestId('sg-use-file').click();
  await expect(page.getByTestId('sg-state')).toContainText('Syncing from the Claude sync file. 1 open task from Service Gate.');
  await expect(page.getByTestId('sg-file')).toHaveText(file);
  await page.getByTestId('nav-upcoming').click();
  await expect(rows(page).first()).toContainText('F110 ABAP Enhancements');
  await expect(rows(page).first().getByTestId('sg-tag')).toHaveText('SG · PRJ-0076');

  write([task('a', { status: 'done' }), task('d', { title: 'Budget transfer workflow' })]);
  await page.getByTestId('nav-settings').click();
  await page.getByTestId('sg-sync').click();
  await expect(page.getByTestId('sg-sync')).toHaveText('Sync now');
  await page.getByTestId('nav-upcoming').click();
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page).first()).toContainText('Budget transfer workflow');

  await page.getByTestId('nav-settings').click();
  await page.getByTestId('sg-disconnect').click();
  await expect(page.getByTestId('sg-use-file')).toBeVisible();
});
