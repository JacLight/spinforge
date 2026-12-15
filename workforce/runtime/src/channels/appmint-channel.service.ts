import { spawn } from 'child_process';
import fs from 'fs-extra';
import * as path from 'path';
import { io, Socket } from 'socket.io-client';
import { createClient } from 'redis';
import config from '../config/config.js';
import { SessionManager } from '../services/session-manager.service.js';
import { UserSession } from '../models/session.model.js';
import { Logger } from '../utils/logger.js';

/**
 * AppMint chat channel — the employee "plugin" that replaces the studio
 * Socket.IO server. Same brain (claude, in the session workspace, subscription
 * auth) and same session/workspace/persistence core as vibe-studio; the only
 * difference is the channel: this dials OUT to AppMint's /chat as a staff
 * agent, feeds inbound customer messages into claude, and sends replies back.
 *
 * Config (env):
 *   APPMINT_URL, ORG_ID, EMPLOYEE_EMAIL, EMPLOYEE_PASSWORD | EMPLOYEE_TOKEN
 *   PERSONA            the employee's instructions (written as workspace CLAUDE.md)
 *   CUSTOMER_ID, EMPLOYEE_ID, REDIS_HOST/PORT/DB   owner-comms channel (optional)
 */
export class AppMintChannel {
  private logger = new Logger('AppMintChannel');
  private appmintUrl = process.env['APPMINT_URL'] || 'https://appengine.appmint.io';
  private orgId = process.env['ORG_ID'] || 'demo';
  private email = process.env['EMPLOYEE_EMAIL'] || '';
  private password = process.env['EMPLOYEE_PASSWORD'] || '';
  private token = process.env['EMPLOYEE_TOKEN'] || '';
  private persona = process.env['PERSONA'] || '';
  private socket?: Socket;
  private heartbeat?: ReturnType<typeof setInterval>;
  // One claude turn at a time per conversation — no overlapping replies.
  private busy = new Set<string>();

  constructor(private sessionManager: SessionManager) {}

  async start(): Promise<void> {
    if (!this.token && (!this.email || !this.password)) {
      throw new Error('EMPLOYEE_TOKEN, or EMPLOYEE_EMAIL + EMPLOYEE_PASSWORD, required');
    }
    if (!this.token) {
      this.logger.info(`Signing in ${this.email} to ${this.appmintUrl} (org ${this.orgId})`);
      this.token = await this.signin();
    }
    this.connect();
    await this.startOwnerComms();
  }

  private async signin(): Promise<string> {
    const res = await fetch(`${this.appmintUrl}/profile/user/signin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', orgid: this.orgId },
      body: JSON.stringify({ email: this.email, password: this.password }),
    });
    if (!res.ok) throw new Error(`signin ${res.status}: ${await res.text()}`);
    const body: any = await res.json();
    const token = body?.token || body?.accessToken || body?.data?.token;
    if (!token) throw new Error('signin ok but no token in response');
    return token;
  }

  private connect(): void {
    const socket = io(`${this.appmintUrl}/chat`, {
      transports: ['websocket'],
      auth: { token: this.token, orgId: this.orgId },
    });
    this.socket = socket;

    socket.on('connect', () => this.logger.info(`chat socket connected ${socket.id}`));
    socket.on('authenticate', (r: any) => {
      if (r?.success) {
        this.logger.info(`authenticated as ${r.user?.role} ${r.user?.email}`);
        socket.emit('set-status', { status: 'available' });
        // Keep presence fresh — AppMint marks an agent offline without a
        // periodic status heartbeat even while the socket stays open.
        if (this.heartbeat) clearInterval(this.heartbeat);
        this.heartbeat = setInterval(() => { this.socket?.emit('set-status', { status: 'available' }); }, 25000);
      } else this.logger.error(`AUTH FAILED ${JSON.stringify(r)}`);
    });

    // Diagnostic: log EVERY inbound event (truncated) so we can see exactly
    // what AppMint delivers and how a customer message is shaped.
    socket.onAny((event: string, ...args: any[]) => {
      if (event === 'chat-stream') return;
      this.logger.info(`appmint event <${event}>: ${JSON.stringify(args).slice(0, 500)}`);
    });

    socket.on('message', (msg: any) => this.onCustomerMessage(msg));
    socket.on('chat-message', (msg: any) => this.onCustomerMessage(msg));
    socket.on('chat-transferred', (t: any) => { this.logger.info(`chat-transferred ${t?.chatId}`); if (t?.chatId) socket.emit('join-chat', { chatId: t.chatId }); });
    // A queued chat waits for an agent to accept — grab it so messages flow.
    socket.on('queue-notification', (n: any) => { this.logger.info(`queue-notification ${n?.chatId} — accepting`); socket.emit('pick-next', {}); if (n?.chatId) socket.emit('join-chat', { chatId: n.chatId }); });
    socket.on('disconnect', (r: string) => this.logger.info(`chat socket disconnected: ${r}`));
    socket.on('connect_error', (e: Error) => this.logger.error(`chat connect_error: ${e.message}`));
  }

  private async onCustomerMessage(msg: any): Promise<void> {
    const d = msg?.data || msg;
    this.logger.info(`inbound message raw: ${JSON.stringify(d).slice(0, 500)}`);
    const content = d?.content ?? d?.message ?? d?.text;
    const from: string | undefined = d?.from ?? d?.sender ?? d?.senderEmail ?? d?.userEmail;
    const chatId: string | undefined = d?.chatId ?? d?.roomId ?? d?.conversationId;
    // React to inbound messages that aren't our own or system-generated.
    if (!content || from === this.email || d?.type === 'system') { this.logger.info('  (skipped: no content / own / system)'); return; }
    const customerEmail = from || chatId;
    if (!chatId || this.busy.has(chatId)) { this.logger.info(`  (skipped: no chatId or busy)`); return; }
    d.content = content;

    this.busy.add(chatId);
    this.logger.info(`turn chat=${chatId} from=${customerEmail} :: ${String(d.content).slice(0, 80)}`);
    try {
      this.socket?.emit('join-chat', { chatId });
      const session = await this.ensureSession(chatId);
      const reply = await this.runClaude(session, String(d.content));
      this.socket?.emit('sendMessage', { to: customerEmail, content: reply, chatId, type: 'ai-assistant' });
      this.logger.info(`replied ${chatId}`);
    } catch (e: any) {
      this.logger.error(`turn failed: ${e.message}`);
    } finally {
      this.busy.delete(chatId);
    }
  }

  // One session (and workspace) per conversation, so context is isolated and
  // --resume gives each chat its own memory. Persona → workspace CLAUDE.md.
  private async ensureSession(chatId: string): Promise<UserSession> {
    const userId = `chat:${chatId}`;
    const existing = await this.sessionManager.getSession(userId);
    const session = existing || await this.sessionManager.createSession(userId, this.orgId, `chat-${chatId}`);
    if (this.persona) {
      const claudeMd = path.join(session.workspace, 'CLAUDE.md');
      if (!(await fs.pathExists(claudeMd))) await fs.writeFile(claudeMd, this.persona, 'utf8');
    }
    return session;
  }

  // Spawn claude the SAME way session-manager does (stream-json, max-turns,
  // skip-permissions, --resume for continuity, subscription auth via env), but
  // sink the final text back to the caller instead of a studio socket.
  private runClaude(session: UserSession, prompt: string): Promise<string> {
    return new Promise((resolve) => {
      const args: string[] = [
        '-p', prompt,
        '--output-format', 'stream-json',
        '--max-turns', config.claude.maxTurns.toString(),
        '--verbose',
        '--dangerously-skip-permissions',
      ];
      if (session.claudeSessionId) args.push('--resume', session.claudeSessionId);
      if (config.claude.model) args.push('--model', config.claude.model);

      const child = spawn(config.session.claudeExecutablePath, args, {
        cwd: session.workspace,
        env: { ...process.env, ANTHROPIC_API_KEY: process.env['ANTHROPIC_API_KEY'] || '' },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      // The prompt is passed via -p; close stdin so claude doesn't wait on it.
      child.stdin?.end();
      session.activeProcess = child;

      let buf = '';
      let assistantText = '';
      let resultText = '';
      const handleEvent = (evt: any) => {
        if (evt.type === 'system' && evt.subtype === 'init' && evt.session_id) session.claudeSessionId = evt.session_id;
        if (evt.type === 'assistant' && evt.subtype === 'text' && evt.text) assistantText += evt.text;
        if (evt.type === 'result' && typeof evt.result === 'string') resultText = evt.result;
      };

      child.stdout?.on('data', (chunk: Buffer) => {
        buf += chunk.toString();
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const line of lines) { const t = line.trim(); if (!t) continue; try { handleEvent(JSON.parse(t)); } catch { /* non-JSON line */ } }
      });
      let stderr = '';
      child.stderr?.on('data', (c: Buffer) => { stderr += c.toString(); });
      child.on('close', (code: number | null) => {
        session.activeProcess = undefined;
        if (buf.trim()) { try { handleEvent(JSON.parse(buf.trim())); } catch { /* ignore */ } }
        const out = (resultText || assistantText).trim();
        if (out) resolve(out);
        else resolve(`(no reply${code ? ` — claude exited ${code}` : ''}${stderr ? `: ${stderr.trim().slice(0, 200)}` : ''})`);
      });
    });
  }

  // Owner-comms: the admin console talks to this employee over Redis,
  // independent of AppMint chat. Tail the inbox, answer onto the transcript.
  private async startOwnerComms(): Promise<void> {
    const cid = process.env['CUSTOMER_ID'];
    const eid = process.env['EMPLOYEE_ID'];
    const host = process.env['REDIS_HOST'];
    if (!cid || !eid || !host) return;
    try {
      const sub = createClient({ socket: { host, port: Number(process.env['REDIS_PORT'] || 16378) }, database: Number(process.env['REDIS_DB'] ?? 1) });
      const pub = sub.duplicate();
      sub.on('error', (e) => this.logger.error(`redis sub error ${e.message}`));
      await sub.connect(); await pub.connect();
      const inbox = `employee:${cid}:${eid}:inbox`;
      const msgs = `employee:${cid}:${eid}:msgs`;
      await sub.subscribe(inbox, async (raw) => {
        let m: any; try { m = JSON.parse(raw); } catch { return; }
        if (!m?.text) return;
        this.logger.info(`owner comms → ${String(m.text).slice(0, 60)}`);
        const session = await this.ensureSession('owner');
        const reply = await this.runClaude(session, String(m.text));
        await pub.rPush(msgs, JSON.stringify({ from: 'employee', text: reply, at: new Date().toISOString() }));
      });
      this.logger.info(`owner-comms channel active: ${inbox}`);
    } catch (e: any) {
      this.logger.error(`owner-comms disabled: ${e.message}`);
    }
  }
}
