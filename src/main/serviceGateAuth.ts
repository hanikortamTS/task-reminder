/** Service Gate sign-in (v1.1): OAuth 2.1 with PKCE through the system browser and a loopback redirect (RFC 8252). */
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';

/** Read-only access is all Task Reminder needs, whatever else the server offers. */
export const SG_SCOPES = 'tasks.read account.read';
export const SG_REDIRECT_PORT = 47823;
const SIGN_IN_TIMEOUT_MS = 5 * 60_000;

export interface Secret {
  encrypt(plain: string): string;
  decrypt(stored: string): string;
}

interface Stored {
  client?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
}

export interface AuthDeps {
  file: string;
  secret: Secret;
  openBrowser: (url: string) => void | Promise<void>;
  port?: number;
}

export class SignInNeededError extends Error {
  readonly code = 'SIGN_IN_NEEDED';
  constructor() {
    super('Sign in to Service Gate from Settings.');
  }
}

export class ServiceGateAuth implements OAuthClientProvider {
  private verifier = '';
  private pendingCode: Promise<string> | null = null;
  private server: http.Server | null = null;
  /** false while syncing in the background: never pop a browser window without a click. */
  interactive = false;

  constructor(private readonly d: AuthDeps) {}

  get port(): number {
    return this.d.port ?? SG_REDIRECT_PORT;
  }

  get redirectUrl(): string {
    return `http://127.0.0.1:${this.port}/callback`;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: 'Task Reminder',
      redirect_uris: [this.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: SG_SCOPES,
    };
  }

  private load(): Stored {
    try {
      return JSON.parse(this.d.secret.decrypt(fs.readFileSync(this.d.file, 'utf8'))) as Stored;
    } catch {
      return {};
    }
  }

  private save(patch: Stored): void {
    const next = { ...this.load(), ...patch };
    const tmp = `${this.d.file}.tmp`;
    fs.writeFileSync(tmp, this.d.secret.encrypt(JSON.stringify(next)), { mode: 0o600 });
    fs.renameSync(tmp, this.d.file);
  }

  isSignedIn(): boolean {
    return !!this.load().tokens;
  }

  clientInformation() {
    return this.load().client;
  }

  saveClientInformation(client: OAuthClientInformationMixed): void {
    this.save({ client });
  }

  tokens() {
    return this.load().tokens;
  }

  saveTokens(tokens: OAuthTokens): void {
    this.save({ tokens });
  }

  saveCodeVerifier(v: string): void {
    this.verifier = v;
  }

  codeVerifier(): string {
    if (!this.verifier) throw new Error('No sign-in in progress');
    return this.verifier;
  }

  invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery'): void {
    const s = this.load();
    if (scope === 'all') this.clear();
    else if (scope === 'tokens') this.save({ ...s, tokens: undefined });
    else if (scope === 'client') this.save({ ...s, client: undefined });
    else if (scope === 'verifier') this.verifier = '';
  }

  clear(): void {
    try {
      fs.rmSync(this.d.file, { force: true });
    } catch {
      /* already gone */
    }
    this.verifier = '';
  }

  async redirectToAuthorization(url: URL): Promise<void> {
    if (!this.interactive) throw new SignInNeededError();
    url.searchParams.set('scope', SG_SCOPES);
    this.pendingCode = this.listenForCode(url.searchParams.get('state'));
    this.pendingCode.catch(() => {}); // observed later by waitForCode(); never an unhandled rejection
    await this.d.openBrowser(url.toString());
  }

  /** The authorization code from the browser redirect, once the person has signed in. */
  waitForCode(): Promise<string> {
    if (!this.pendingCode) return Promise.reject(new Error('No sign-in in progress'));
    return this.pendingCode;
  }

  private listenForCode(state: string | null): Promise<string> {
    this.server?.close();
    return new Promise<string>((resolve, reject) => {
      const done = (err: Error | null, code?: string) => {
        clearTimeout(timer);
        this.server?.close();
        this.server = null;
        if (err) reject(err);
        else resolve(code!);
      };
      const timer = setTimeout(() => done(new Error('Sign-in timed out. Try again from Settings.')), SIGN_IN_TIMEOUT_MS);
      const server = http.createServer((req, res) => {
        const u = new URL(req.url ?? '/', this.redirectUrl);
        if (u.pathname !== '/callback') {
          res.writeHead(404).end();
          return;
        }
        const code = u.searchParams.get('code');
        const error = u.searchParams.get('error');
        const ok = !!code && !error && (state === null || u.searchParams.get('state') === state);
        res.writeHead(ok ? 200 : 400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          `<!doctype html><meta charset="utf-8"><title>Task Reminder</title><body style="font:16px system-ui;padding:40px">` +
            (ok ? 'Task Reminder is connected to Service Gate. You can close this tab.' : 'Sign-in did not complete. Go back to Task Reminder and try again.') +
            '</body>',
        );
        done(ok ? null : new Error(error ? `Service Gate refused the sign-in (${error}).` : 'Sign-in did not complete.'), code ?? undefined);
      });
      server.on('error', (e) => done(new Error(`Cannot listen for the sign-in on port ${this.port}: ${(e as Error).message}`)));
      server.listen(this.port, '127.0.0.1');
      this.server = server;
    });
  }

  /** For tests: the port actually bound. */
  boundPort(): number | null {
    return (this.server?.address() as AddressInfo | null)?.port ?? null;
  }
}
