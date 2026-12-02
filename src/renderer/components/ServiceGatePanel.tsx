/** Settings → Service Gate (v1.1): connect once, then tasks assigned to me sync every 15 minutes. */
import { useEffect, useState } from 'react';
import { api, unwrap, type ServiceGateStatus } from '../api';

const when = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : 'never';

export function ServiceGatePanel() {
  const [st, setSt] = useState<ServiceGateStatus | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    void unwrap(api().serviceGate.status()).then(setSt);
  }, []);

  const run = async (label: string, fn: () => ReturnType<ReturnType<typeof api>['serviceGate']['status']>) => {
    setBusy(label);
    setErr(null);
    try {
      setSt(await unwrap(fn()));
    } catch (e) {
      setErr((e as Error).message);
      setSt(await unwrap(api().serviceGate.status()));
    } finally {
      setBusy(null);
    }
  };

  if (!st) return null;
  const connected = !!st.inboxFile || (st.enabled && st.signedIn);
  return (
    <div className="field" data-testid="sg-panel">
      <span>Service Gate</span>
      {connected ? (
        <>
          <p className="small" data-testid="sg-state">
            {st.inboxFile ? 'Syncing from the Claude sync file' : 'Connected'}. {st.taskCount} open task{st.taskCount === 1 ? '' : 's'} from Service Gate. Last sync: {when(st.lastSyncAt)}.{' '}
            {st.inboxFile ? 'Picked up automatically when the file changes.' : `Syncs every ${st.intervalMin} minutes.`}
          </p>
          <div className="actions">
            <button data-testid="sg-sync" disabled={!!busy} onClick={() => void run('sync', () => api().serviceGate.sync())}>
              {busy === 'sync' ? 'Syncing…' : 'Sync now'}
            </button>
            <button data-testid="sg-disconnect" disabled={!!busy} onClick={() => void run('disconnect', () => api().serviceGate.disconnect())}>
              {st.inboxFile ? 'Stop syncing' : 'Disconnect'}
            </button>
          </div>
          {st.inboxFile && (
            <p className="muted small" data-testid="sg-file">
              {st.inboxFile}
            </p>
          )}
        </>
      ) : (
        <>
          <p className="small muted">Get reminders for the tasks assigned to you in Service Gate. Read-only: nothing is changed in Service Gate.</p>
          <div className="actions">
            <button className="primary" data-testid="sg-connect" disabled={!!busy} onClick={() => void run('connect', () => api().serviceGate.connect())}>
              {busy === 'connect' ? 'Waiting for sign-in in your browser…' : 'Connect Service Gate'}
            </button>
            <button data-testid="sg-use-file" disabled={!!busy} onClick={() => void run('file', () => api().serviceGate.useFile())}>
              Use a sync file from Claude…
            </button>
          </div>
        </>
      )}
      {(err ?? st.lastError) && (
        <div className="hint" role="status" data-testid="sg-error">
          {err ?? st.lastError}
        </div>
      )}
    </div>
  );
}
