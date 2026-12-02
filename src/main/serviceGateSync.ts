/** Service Gate MCP client (v1.1): signs in, reads "my tasks" through the server's tools, hands them to the store. */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import { parseRemoteTasks, pickTasksTool, tasksToolArgs, toolResultPayload, type RemoteTask, type ToolInfo } from '../core/serviceGate';
import { SignInNeededError, type ServiceGateAuth } from './serviceGateAuth';

export interface SyncOutcome {
  tasks: RemoteTask[];
  tool: string;
  me: { id: string | null; name: string | null };
}

export interface SyncDeps {
  url: () => string;
  auth: ServiceGateAuth;
  version: string;
  log: (level: 'info' | 'warn' | 'error', msg: string) => void;
}

const MAX_PAGES = 10;
const obj = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

export class ServiceGateSync {
  constructor(private readonly d: SyncDeps) {}

  private async open(interactive: boolean): Promise<Client> {
    const make = () => new StreamableHTTPClientTransport(new URL(this.d.url()), { authProvider: this.d.auth });
    const client = new Client({ name: 'task-reminder', version: this.d.version });
    this.d.auth.interactive = interactive;
    let transport = make();
    try {
      await client.connect(transport);
      return client;
    } catch (e) {
      if (!(e instanceof UnauthorizedError) || !interactive) throw e instanceof UnauthorizedError ? new SignInNeededError() : e;
    } finally {
      this.d.auth.interactive = false;
    }
    // Interactive sign-in: the browser is open; wait for the redirect, swap the code for tokens, connect again.
    const code = await this.d.auth.waitForCode();
    await transport.finishAuth(code);
    transport = make();
    const again = new Client({ name: 'task-reminder', version: this.d.version });
    await again.connect(transport);
    return again;
  }

  /** Signs in (opening the browser if needed) and checks that a tasks tool exists. */
  async connect(): Promise<{ tool: string }> {
    const client = await this.open(true);
    try {
      const { tools } = await client.listTools();
      this.d.log('info', `servicegate tools: ${tools.map((t) => t.name).join(', ')}`);
      const tool = pickTasksTool(tools as ToolInfo[]);
      if (!tool) throw new Error('Service Gate did not offer a tool to read tasks.');
      return { tool: tool.name };
    } finally {
      await client.close().catch(() => {});
    }
  }

  private async whoAmI(client: Client, tools: ToolInfo[]): Promise<{ id: string | null; name: string | null }> {
    const meTool = tools.find((t) => /^(me|whoami|who_am_i|get_?me|current_?user|get_?current_?user|account(_?info)?|get_?account|get_?profile|profile)$/i.test(t.name));
    if (!meTool) return { id: null, name: null };
    try {
      const r = await client.callTool({ name: meTool.name, arguments: {} });
      let p = obj(toolResultPayload(r as never));
      p = obj(p?.user) ?? obj(p?.account) ?? p;
      const s = (v: unknown) => (typeof v === 'string' && v ? v : null);
      return { id: s(p?.id) ?? s(p?.userId), name: s(p?.name) ?? s(p?.displayName) ?? s(p?.fullName) };
    } catch (e) {
      this.d.log('warn', `servicegate ${meTool.name} failed: ${(e as Error).message}`);
      return { id: null, name: null };
    }
  }

  /** Reads my Service Gate tasks. Background syncs never open the browser (SignInNeededError instead). */
  async fetchMyTasks(): Promise<SyncOutcome> {
    const client = await this.open(false);
    try {
      const { tools } = await client.listTools();
      const tool = pickTasksTool(tools as ToolInfo[]);
      if (!tool) throw new Error('Service Gate did not offer a tool to read tasks.');
      const me = await this.whoAmI(client, tools as ToolInfo[]);
      const args = tasksToolArgs(tool, me);
      const hasPage = Object.keys(tool.inputSchema?.properties ?? {}).includes('page');
      const all: RemoteTask[] = [];
      for (let page = 1; page <= MAX_PAGES; page++) {
        const r = await client.callTool({ name: tool.name, arguments: hasPage ? { ...args, page } : args });
        if ((r as { isError?: boolean }).isError) throw new Error(`Service Gate tool ${tool.name} returned an error.`);
        const payload = toolResultPayload(r as never);
        all.push(...parseRemoteTasks(payload));
        const totalPages = Number(obj(payload)?.totalPages ?? 1);
        if (!hasPage || !(totalPages > page)) break;
      }
      // Only tasks owned by me, when the server says who owns what.
      const mine = me.id || me.name ? all.filter((t) => (!t.ownerId && !t.ownerName) || t.ownerId === me.id || (!!me.name && t.ownerName === me.name)) : all;
      return { tasks: mine, tool: tool.name, me };
    } finally {
      await client.close().catch(() => {});
    }
  }
}
