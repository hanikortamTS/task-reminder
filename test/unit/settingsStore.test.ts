import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SettingsStore } from '../../src/core/settingsStore';
import { DEFAULT_SETTINGS } from '../../src/core/types';

describe('SettingsStore', () => {
  it('returns defaults, persists changes and ignores invalid files', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trs-'));
    const s = new SettingsStore(dir);
    expect(s.load()).toEqual(DEFAULT_SETTINGS);
    expect(s.get().serviceGate).toMatchObject({ enabled: false, url: 'https://ts-eportal.com/pms/mcp', intervalMin: 15 });
    s.set({ launchAtStartup: false });
    expect(new SettingsStore(dir).load().launchAtStartup).toBe(false);
    fs.writeFileSync(path.join(dir, 'settings.json'), '{"defaultOffsets":"bad"}');
    expect(new SettingsStore(dir).load().defaultOffsets).toEqual([60, 0]);
    fs.rmSync(dir, { recursive: true });
  });

  it('keeps Service Gate settings from v1.1 and fills in missing ones (v1.0 files have none)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trs-'));
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ launchAtStartup: false, serviceGate: { enabled: true, lastSyncAt: '2026-12-01T10:00:00Z' } }));
    const s = new SettingsStore(dir).load();
    expect(s.launchAtStartup).toBe(false);
    expect(s.serviceGate).toEqual({ ...DEFAULT_SETTINGS.serviceGate, enabled: true, lastSyncAt: '2026-12-01T10:00:00Z' });
    fs.rmSync(dir, { recursive: true });
  });
});
