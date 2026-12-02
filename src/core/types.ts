/** Data model — LLD §2 (SR-002, SR-011). */
export type TaskStatus = 'open' | 'done';

export interface Task {
  id: string;
  title: string;
  /** ISO-8601 instant (UTC), or null for "no deadline". Displayed in local time. */
  deadline: string | null;
  notes: string;
  priority: boolean;
  /** Minutes before the deadline at which to remind. [] = no reminder. */
  reminderOffsets: number[];
  status: TaskStatus;
  snoozedUntil: string | null;
  /** Keys of reminders already shown ("<offset>@<deadline>"), prevents duplicates. */
  firedReminders: string[];
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  /** Set when the task comes from Service Gate (sync, v1.1). Absent for tasks added in the app. */
  source?: TaskSource;
}

export interface TaskSource {
  system: 'servicegate';
  remoteId: string;
  /** e.g. "PRJ-0070 · New_SAP_NDF Support & Enhancement" */
  project: string | null;
  /** Service Gate status as last seen, e.g. "open", "in_progress". */
  remoteStatus: string;
  /** Remote due value as last seen (date or instant), to notice changes. */
  remoteDue: string | null;
}

export interface TaskFile {
  version: 1;
  tasks: Task[];
}

export interface Settings {
  launchAtStartup: boolean;
  defaultOffsets: number[];
  lastCheckedAt: string | null;
  serviceGate: ServiceGateSettings;
}

export interface ServiceGateSettings {
  enabled: boolean;
  /** MCP endpoint of Service Gate. */
  url: string;
  /** Minutes between automatic syncs. */
  intervalMin: number;
  lastSyncAt: string | null;
  lastError: string | null;
  /** Sync file written by a scheduled Claude task (Service Gate connector), or null. */
  inboxFile: string | null;
}

export const SERVICE_GATE_URL = 'https://ts-eportal.com/pms/mcp';

export const DEFAULT_SETTINGS: Settings = {
  launchAtStartup: true,
  defaultOffsets: [60, 0],
  lastCheckedAt: null,
  serviceGate: { enabled: false, url: SERVICE_GATE_URL, intervalMin: 15, lastSyncAt: null, lastError: null, inboxFile: null },
};

export interface NewTaskInput {
  title: string;
  deadline?: string | null;
  notes?: string;
  priority?: boolean;
  reminderOffsets?: number[];
}

export type TaskPatch = Partial<Pick<Task, 'title' | 'deadline' | 'notes' | 'priority' | 'reminderOffsets' | 'status'>>;
