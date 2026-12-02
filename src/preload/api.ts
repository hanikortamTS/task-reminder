/** Typed, minimal bridge — HLD-006 (SR-014). The renderer never sees ipcRenderer. */
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';

const invoke = (channel: string, ...args: unknown[]) => ipcRenderer.invoke(channel, ...args);
const on = (channel: string, cb: (payload: unknown) => void) => {
  const h = (_e: IpcRendererEvent, p: unknown) => cb(p);
  ipcRenderer.on(channel, h);
  return () => ipcRenderer.removeListener(channel, h);
};

const api = {
  tasks: {
    list: () => invoke('tasks.list'),
    create: (input: unknown) => invoke('tasks.create', input),
    update: (id: string, patch: unknown) => invoke('tasks.update', id, patch),
    delete: (id: string) => invoke('tasks.delete', id),
    restore: (task: unknown) => invoke('tasks.restore', task),
  },
  reminders: { snooze: (id: string, choice: string) => invoke('reminders.snooze', id, choice) },
  settings: { get: () => invoke('settings.get'), set: (patch: unknown) => invoke('settings.set', patch) },
  data: { export: () => invoke('data.export'), import: () => invoke('data.import') },
  app: { info: () => invoke('app.info'), log: (level: string, message: string) => invoke('app.log', level, message) },
  quick: { close: () => invoke('quick.close') },
  serviceGate: {
    status: () => invoke('sg.status'),
    connect: () => invoke('sg.connect'),
    sync: () => invoke('sg.sync'),
    useFile: () => invoke('sg.useFile'),
    disconnect: () => invoke('sg.disconnect'),
  },
  onTasksChanged: (cb: (tasks: unknown) => void) => on('tasks.changed', cb),
  onFocusTask: (cb: (p: unknown) => void) => on('ui.focusTask', cb),
  onMissed: (cb: (p: unknown) => void) => on('ui.missed', cb),
  onQuickReset: (cb: (p: unknown) => void) => on('ui.quickReset', cb),
};

contextBridge.exposeInMainWorld('api', api);
export type Api = typeof api;
