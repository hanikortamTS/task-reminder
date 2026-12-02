/** App shell — HLD-001 / LLD-001 (SR-005, SR-006, SR-010, SR-012, SR-014). */
import { app, BrowserWindow, dialog, globalShortcut, powerMonitor, safeStorage, shell } from 'electron';
import * as path from 'node:path';
import { TaskStore } from '../core/taskStore';
import { SettingsStore } from '../core/settingsStore';
import { dueTasks } from '../core/selectors';
import { snoozeTarget } from '../core/dates';
import { PROTOCOL, findActionUrl, type ToastAction } from '../core/protocol';
import { exportTasks, readImport } from '../core/dataTransfer';
import { createLogger } from '../core/logger';
import { SchedulerService } from './schedulerService';
import { Notifier } from './notifier';
import { AppTray } from './tray';
import { registerIpc } from './ipc';
import { appIcon } from './icons';
import { ServiceGateAuth, type Secret } from './serviceGateAuth';
import { ServiceGateSync } from './serviceGateSync';
import { readSyncFile } from '../core/serviceGate';
import * as fs from 'node:fs';

const APP_ID = 'com.hani.taskreminder';
const QUICK_SHORTCUT = 'Control+Alt+T';
const E2E = process.env.TASKREMINDER_E2E === '1';

// Data lives in %APPDATA%\TaskReminder (SD-002); tests point it at a temp folder.
app.setName('Task Reminder');
const dataDir = process.env.TASKREMINDER_DATA_DIR || path.join(app.getPath('appData'), 'TaskReminder');
app.setPath('userData', path.join(dataDir, 'electron'));
const logger = createLogger(path.join(dataDir, 'logs'));
process.on('uncaughtException', (e) => logger.log('error', `uncaught: ${e.stack ?? e.message}`));
process.on('unhandledRejection', (e) => logger.log('error', `unhandled rejection: ${String(e)}`));
app.setAppUserModelId(APP_ID); // Windows only shows toasts for apps with an AppUserModelID.

// taskreminder:// links from toast buttons (US-011). In development the script path must be passed too.
if (process.platform === 'win32' && !E2E) {
  if (process.defaultApp && process.argv[1]) app.setAsDefaultProtocolClient(PROTOCOL, process.execPath, [path.resolve(process.argv[1])]);
  else app.setAsDefaultProtocolClient(PROTOCOL);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  let win: BrowserWindow | null = null;
  let quick: BrowserWindow | null = null;
  let tray: AppTray | null = null;
  let quitting = false;
  let pausedUntil = 0;
  let shortcutOk = false;
  /** Tasks from the last missed-reminder catch-up; the renderer may not be listening yet at start-up. */
  let lastMissed: string[] = [];
  const startHidden = process.argv.includes('--hidden');

  const settings = new SettingsStore(dataDir);
  const store = new TaskStore(dataDir, () => settings.get().defaultOffsets);

  // Service Gate sync (v1.1). Tokens are encrypted with Windows DPAPI through safeStorage.
  const secret: Secret = {
    encrypt: (plain) => (safeStorage.isEncryptionAvailable() ? 'dpapi:' + safeStorage.encryptString(plain).toString('base64') : 'plain:' + plain),
    decrypt: (stored) => (stored.startsWith('dpapi:') ? safeStorage.decryptString(Buffer.from(stored.slice(6), 'base64')) : stored.replace(/^plain:/, '')),
  };
  const sgUrl = () => process.env.TASKREMINDER_SG_URL || settings.get().serviceGate.url;
  const sgAuth = new ServiceGateAuth({
    file: path.join(dataDir, 'servicegate-auth.dat'),
    secret,
    openBrowser: async (url) => {
      // Only ever open the sign-in page of the configured Service Gate host.
      if (new URL(url).origin !== new URL(sgUrl()).origin) throw new Error('Unexpected sign-in address');
      if (E2E) (globalThis as Record<string, unknown>).__sgAuthUrl = url;
      else await shell.openExternal(url);
    },
    port: process.env.TASKREMINDER_SG_PORT ? Number(process.env.TASKREMINDER_SG_PORT) : undefined,
  });
  const sgClient = new ServiceGateSync({ url: sgUrl, auth: sgAuth, version: app.getVersion(), log: (l, m) => logger.log(l, m) });
  let sgRunning: Promise<unknown> | null = null;

  const sgSetState = (patch: Partial<ReturnType<typeof settings.get>['serviceGate']>) =>
    settings.set({ serviceGate: { ...settings.get().serviceGate, ...patch } });

  /** Sync file from a scheduled Claude task: applied when it changes (mtime), or on demand. */
  let sgFileMtime = 0;
  const sgFromFile = (file: string, force: boolean) => {
    const st = fs.statSync(file);
    if (!force && st.mtimeMs === sgFileMtime) return null;
    const r = readSyncFile(fs.readFileSync(file, 'utf8'));
    sgFileMtime = st.mtimeMs;
    return { tasks: r.tasks, at: r.syncedAt ?? new Date(st.mtimeMs).toISOString(), via: 'file' };
  };

  const sgSync = async (force = false) => {
    const sg = settings.get().serviceGate;
    if (!sg.enabled && !sg.inboxFile) return null;
    if (sgRunning) return sgRunning;
    const run = (async () => {
      try {
        const r = sg.inboxFile
          ? sgFromFile(sg.inboxFile, force)
          : await sgClient.fetchMyTasks().then((x) => ({ tasks: x.tasks, at: new Date().toISOString(), via: x.tool }));
        if (!r) return null; // sync file unchanged
        const counts = store.applyRemote(r.tasks);
        sgSetState({ lastSyncAt: r.at, lastError: null });
        logger.log('info', `servicegate sync via ${r.via}: ${r.tasks.length} tasks, +${counts.added} ~${counts.updated} done${counts.closed}`);
        if (counts.added + counts.updated + counts.closed > 0) onTasksChanged();
        return { ...counts, total: r.tasks.length };
      } catch (e) {
        const err = e as NodeJS.ErrnoException;
        const msg = err.code === 'ENOENT' ? 'The Service Gate sync file is not there yet. It appears after the first scheduled Claude sync.' : err.message;
        sgSetState({ lastError: msg });
        logger.log('warn', `servicegate sync failed: ${msg}`);
        throw new Error(msg);
      }
    })();
    // Cleared only after the run settles: a file sync finishes synchronously, before this line runs.
    sgRunning = run.finally(() => {
      sgRunning = null;
    });
    return sgRunning;
  };

  const sgStatus = () => {
    const sg = settings.get().serviceGate;
    return { ...sg, url: sgUrl(), signedIn: sgAuth.isSignedIn(), taskCount: store.list().filter((t) => t.source && t.status === 'open').length };
  };

  const send = (channel: string, payload: unknown) => win?.webContents.send(channel, payload);

  const showWindow = () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  };

  const focusTask = (id: string | null) => {
    showWindow();
    if (id) send('ui.focusTask', { id, fromReminder: true });
  };

  const notifier = new Notifier(focusTask);

  const refreshBadge = () => tray?.setDue(dueTasks(store.list(), new Date()).length);

  const broadcast = () => {
    send('tasks.changed', store.list());
    refreshBadge();
  };

  const scheduler = new SchedulerService({
    tasks: () => store.list(),
    onDue: (due, { missed }) => {
      const tasks = store.list();
      if (Date.now() >= pausedUntil) {
        if (missed) {
          notifier.missed(tasks, due);
          lastMissed = [...new Set(due.map((r) => r.taskId))];
          send('ui.missed', { ids: lastMissed });
        } else notifier.remind(tasks, due);
      }
      store.markFired(due);
      broadcast();
    },
    onChecked: (at) => settings.set({ lastCheckedAt: new Date(at).toISOString() }),
  });

  const onTasksChanged = () => {
    scheduler.rearm();
    broadcast();
  };

  /** Toast button / body handler (US-010, US-011). */
  const handleAction = (a: ToastAction) => {
    try {
      if (a.action === 'open') return focusTask(a.id);
      if (a.action === 'done') store.update(a.id, { status: 'done' });
      else store.snooze(a.id, snoozeTarget(a.choice, new Date()).toISOString());
      onTasksChanged();
    } catch {
      focusTask(null); // task was deleted meanwhile: just open the app
    }
  };

  const applyLoginItem = () => {
    // Start with Windows, minimised to the tray (SR-010). Only for the installed/unzipped Windows app.
    if (app.isPackaged && process.platform === 'win32') {
      app.setLoginItemSettings({ openAtLogin: settings.get().launchAtStartup, args: ['--hidden'] });
    }
  };

  const secureWindow = (w: BrowserWindow) => {
    // SR-014: no navigation away from the bundled UI and no new windows.
    w.webContents.on('will-navigate', (e) => e.preventDefault());
    w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  };

  const webPreferences = () => ({
    preload: path.join(__dirname, '..', 'preload', 'api.js'),
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
    webSecurity: true,
    spellcheck: true,
  });

  const rendererHtml = path.join(__dirname, '..', 'renderer', 'index.html');

  const createWindow = () => {
    win = new BrowserWindow({
      width: 1000,
      height: 680,
      minWidth: 720,
      minHeight: 480,
      show: false,
      title: 'Task Reminder',
      icon: appIcon(),
      autoHideMenuBar: true,
      webPreferences: webPreferences(),
    });
    secureWindow(win);
    win.on('close', (e) => {
      if (!quitting) {
        e.preventDefault(); // close-to-tray (US-013)
        win?.hide();
      }
    });
    win.once('ready-to-show', () => {
      if (!startHidden) win?.show();
    });
    void win.loadFile(rendererHtml);
  };

  /** Small always-on-top quick-add box (US-014). */
  const openQuick = () => {
    if (quick && !quick.isDestroyed()) {
      quick.show();
      quick.focus();
      quick.webContents.send('ui.quickReset', {});
      return;
    }
    quick = new BrowserWindow({
      width: 520,
      height: 150,
      frame: false,
      resizable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      show: false,
      title: 'Add a task',
      icon: appIcon(),
      webPreferences: webPreferences(),
    });
    secureWindow(quick);
    quick.on('blur', () => {
      if (!E2E) quick?.hide();
    });
    quick.once('ready-to-show', () => {
      quick?.show();
      quick?.focus();
    });
    void quick.loadFile(rendererHtml, { hash: 'quick' });
  };

  const pickPath = async (kind: 'save' | 'open'): Promise<string | null> => {
    if (E2E) return (globalThis as unknown as { __nextDialogPath?: string | null }).__nextDialogPath ?? null;
    const filters = [{ name: 'Task Reminder export', extensions: ['json'] }];
    if (kind === 'save') {
      const r = await dialog.showSaveDialog(win!, { defaultPath: `task-reminder-export-${new Date().toISOString().slice(0, 10)}.json`, filters });
      return r.canceled || !r.filePath ? null : r.filePath;
    }
    const r = await dialog.showOpenDialog(win!, { properties: ['openFile'], filters });
    return r.canceled || !r.filePaths[0] ? null : r.filePaths[0];
  };

  const confirmImport = async (current: number, incoming: number) => {
    if (E2E) return true;
    const r = await dialog.showMessageBox(win!, {
      type: 'question',
      buttons: ['Replace my tasks', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      message: `Replace your ${current} tasks with the ${incoming} tasks in this file?`,
      detail: 'Your current list is kept as tasks.bak.json in case you change your mind.',
    });
    return r.response === 0;
  };

  app.on('second-instance', (_e, argv) => {
    const a = findActionUrl(argv);
    if (a) handleAction(a);
    else showWindow();
  });
  app.on('before-quit', () => {
    quitting = true;
    scheduler.stop();
    settings.set({ lastCheckedAt: new Date().toISOString() });
  });
  app.on('will-quit', () => globalShortcut.unregisterAll());
  app.on('window-all-closed', () => {
    /* keep running in the tray */
  });

  void app.whenReady().then(() => {
    settings.load();
    store.load();
    logger.log('info', `start v${app.getVersion()} tasks=${store.list().length} load=${store.loadResult}`);
    registerIpc({
      store,
      settings,
      changed: onTasksChanged,
      settingsChanged: applyLoginItem,
      info: () => ({ loadResult: store.loadResult, version: app.getVersion(), dataDir, shortcut: shortcutOk ? 'Ctrl+Alt+T' : null, missed: lastMissed }),
      exportData: async () => {
        const p = await pickPath('save');
        return p ? { path: p, count: exportTasks(p, store.list()) } : null;
      },
      importData: async () => {
        const p = await pickPath('open');
        if (!p) return null;
        const tasks = readImport(p); // throws INVALID_FILE and changes nothing
        if (!(await confirmImport(store.list().length, tasks.length))) return null;
        store.replaceAll(tasks);
        return { count: tasks.length };
      },
      log: (level, message) => logger.log(level, message),
      serviceGate: {
        status: sgStatus,
        connect: async () => {
          await sgClient.connect();
          sgSetState({ enabled: true, lastError: null });
          await sgSync();
          return sgStatus();
        },
        syncNow: async () => {
          await sgSync(true);
          return sgStatus();
        },
        useFile: async () => {
          const p = await pickPath('open');
          if (!p) return sgStatus();
          readSyncFile(fs.readFileSync(p, 'utf8')); // refuse a wrong file before switching to it
          sgFileMtime = 0;
          sgSetState({ inboxFile: p, enabled: false, lastError: null });
          await sgSync(true);
          return sgStatus();
        },
        disconnect: () => {
          sgAuth.clear();
          sgFileMtime = 0;
          sgSetState({ enabled: false, inboxFile: null, lastSyncAt: null, lastError: null });
          return sgStatus();
        },
      },
      closeQuick: () => quick?.hide(),
    });
    createWindow();
    tray = new AppTray({
      open: showWindow,
      quickAdd: openQuick,
      isPaused: () => Date.now() < pausedUntil,
      togglePause: () => {
        pausedUntil = Date.now() < pausedUntil ? 0 : Date.now() + 60 * 60_000;
        refreshBadge();
      },
      quit: () => {
        quitting = true;
        app.quit();
      },
    });
    shortcutOk = globalShortcut.register(QUICK_SHORTCUT, openQuick);
    applyLoginItem();
    // Catch up on reminders missed while the app was not running (US-009), then keep scheduling.
    const last = settings.get().lastCheckedAt;
    scheduler.start(last ? Date.parse(last) : null);
    // ...and after the PC wakes up from sleep.
    powerMonitor.on('resume', () => {
      scheduler.tick();
      void sgSync().catch(() => {});
    });
    // Service Gate: sync shortly after start, then every intervalMin minutes (checked each minute).
    setTimeout(() => void sgSync().catch(() => {}), E2E ? 1_000 : 15_000);
    setInterval(() => {
      const sg = settings.get().serviceGate;
      const last = sg.lastSyncAt ? Date.parse(sg.lastSyncAt) : 0;
      if (sg.inboxFile) void sgSync().catch(() => {}); // cheap: only reads the file when it changed
      else if (sg.enabled && Date.now() - last >= sg.intervalMin * 60_000) void sgSync().catch(() => {});
    }, 60_000);
    // Badge depends on the clock ("due within the hour"), so refresh it every minute.
    setInterval(refreshBadge, 60_000);
    refreshBadge();
    // Opened by a toast button while the app was not running.
    const a = findActionUrl(process.argv);
    if (a) win!.webContents.once('did-finish-load', () => handleAction(a));
  });

  if (E2E) {
    // Test seam: lets Playwright read notifications, simulate toast activations and dialogs.
    (globalThis as Record<string, unknown>).__taskReminderTest = {
      notifications: () => notifier.history,
      clickNotification: (taskId: string) => focusTask(taskId),
      toastAction: (url: string) => {
        const a = findActionUrl([url]);
        if (a) handleAction(a);
        return a !== null;
      },
      resume: () => scheduler.tick(),
      openQuick,
      quickVisible: () => (quick && !quick.isDestroyed() ? quick.isVisible() : false),
      badge: () => tray?.badge ?? -1,
      setDialogPath: (p: string | null) => ((globalThis as Record<string, unknown>).__nextDialogPath = p),
      hideWindow: () => win?.close(),
      isVisible: () => win?.isVisible() ?? false,
      sgAuthUrl: () => (globalThis as Record<string, unknown>).__sgAuthUrl ?? null,
    };
  }
}
