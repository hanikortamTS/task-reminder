/** A small fake of Service Gate for tests: OAuth 2.1 (DCR + PKCE) and an MCP endpoint with task tools. */
import * as http from 'node:http';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

export interface FakeTask {
  id: string;
  title: string;
  dueDate: string | null;
  priority: string | null;
  status: string;
  owner: { id: string; name: string };
  project: { code: string; name: string } | null;
}

export interface FakeServiceGate {
  url: string;
  mcpUrl: string;
  tasks: FakeTask[];
  requestedScopes: string[];
  toolCalls: string[];
  close(): Promise<void>;
}

export const ME = { id: 'u-hani', name: 'Hani Kortam' };

export async function startFakeServiceGate(initial: FakeTask[]): Promise<FakeServiceGate> {
  const codes = new Map<string, string>(); // code -> challenge
  const state: FakeServiceGate = { url: '', mcpUrl: '', tasks: initial, requestedScopes: [], toolCalls: [], close: async () => {} };

  const mcp = () => {
    const s = new McpServer({ name: 'fake-servicegate', version: '1.0.0' });
    s.registerTool('get_me', { description: 'Who am I', inputSchema: {} }, async () => {
      state.toolCalls.push('get_me');
      return { content: [{ type: 'text', text: JSON.stringify(ME) }] };
    });
    s.registerTool(
      'list_tasks',
      { description: 'List tasks', inputSchema: { mine: z.boolean().optional(), page: z.number().optional(), size: z.number().optional() } },
      async ({ mine, page = 1, size = 25 }) => {
        state.toolCalls.push(`list_tasks:${mine ? 'mine' : 'all'}:${page}`);
        const rows = state.tasks.filter((t) => !mine || t.owner.id === ME.id);
        const totalPages = Math.max(1, Math.ceil(rows.length / size));
        const items = rows.slice((page - 1) * size, page * size);
        return { content: [{ type: 'text', text: JSON.stringify({ items, page, size, totalItems: rows.length, totalPages }) }] };
      },
    );
    s.registerTool('create_task', { description: 'Create a task', inputSchema: { title: z.string() } }, async () => {
      state.toolCalls.push('create_task');
      return { content: [{ type: 'text', text: '{}' }] };
    });
    return s;
  };

  const json = (res: http.ServerResponse, code: number, body: unknown) => {
    res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  };
  const readBody = (req: http.IncomingMessage) =>
    new Promise<string>((resolve) => {
      let b = '';
      req.on('data', (c) => (b += c));
      req.on('end', () => resolve(b));
    });

  const server = http.createServer(async (req, res) => {
    const base = state.url;
    const u = new URL(req.url ?? '/', base);
    if (u.pathname === '/.well-known/oauth-protected-resource/mcp' || u.pathname === '/.well-known/oauth-protected-resource') {
      return json(res, 200, { resource: state.mcpUrl, authorization_servers: [base], scopes_supported: ['tasks.read', 'tasks.write', 'account.read'], bearer_methods_supported: ['header'] });
    }
    if (u.pathname.startsWith('/.well-known/oauth-authorization-server') || u.pathname.startsWith('/.well-known/openid-configuration')) {
      return json(res, 200, {
        issuer: base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        registration_endpoint: `${base}/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
      });
    }
    if (u.pathname === '/register' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req));
      return json(res, 201, { ...body, client_id: 'client-1', client_id_issued_at: 1 });
    }
    if (u.pathname === '/authorize') {
      state.requestedScopes.push(u.searchParams.get('scope') ?? '');
      const code = `code-${codes.size + 1}`;
      codes.set(code, u.searchParams.get('code_challenge') ?? '');
      const to = new URL(u.searchParams.get('redirect_uri')!);
      to.searchParams.set('code', code);
      const st = u.searchParams.get('state');
      if (st) to.searchParams.set('state', st);
      res.writeHead(302, { Location: to.toString() }).end();
      return;
    }
    if (u.pathname === '/token' && req.method === 'POST') {
      const p = new URLSearchParams(await readBody(req));
      if (p.get('grant_type') === 'authorization_code') {
        const challenge = codes.get(p.get('code') ?? '');
        const ok = challenge && createHash('sha256').update(p.get('code_verifier') ?? '').digest('base64url') === challenge;
        if (!ok) return json(res, 400, { error: 'invalid_grant' });
      }
      return json(res, 200, { access_token: 'token-1', token_type: 'Bearer', expires_in: 3600, refresh_token: 'refresh-1' });
    }
    if (u.pathname === '/mcp') {
      if (req.headers.authorization !== 'Bearer token-1') {
        res.writeHead(401, { 'WWW-Authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` }).end();
        return;
      }
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      const s = mcp();
      res.on('close', () => {
        void transport.close();
        void s.close();
      });
      await s.connect(transport);
      await transport.handleRequest(req, res);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  state.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  state.mcpUrl = `${state.url}/mcp`;
  state.close = () => new Promise<void>((r) => server.close(() => r()));
  return state;
}

/** What the browser does on the consent page: follow the redirect back to the app's loopback address. */
export async function browserApproves(url: string): Promise<void> {
  const r = await fetch(url, { redirect: 'manual' });
  const loc = r.headers.get('location');
  if (loc) await fetch(loc);
}
