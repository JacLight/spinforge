import { Server as SocketIOServer, Socket } from 'socket.io';
import { spawn, ChildProcess } from 'child_process';
import { SessionManager } from './session-manager.service.js';
import { fileService } from './file.service.js';
import { projectIdentityService } from './project-identity.service.js';
import { RuntimeManager } from './runtime-manager.service.js';
import { conversationService } from './conversation.service.js';
import { workspaceWatcher } from './workspace-watcher.service.js';
import type { PersistedMessage } from './conversation.service.js';
import { Logger } from '../utils/logger.js';
import {
  UserSession,
  TaskState
} from '../models/session.model.js';
import config from '../config/config.js';
import { v4 as uuidv4 } from 'uuid';
import { fileURLToPath } from 'url';
import path from 'path';
import fs from 'fs/promises';

// Client-to-server message types
interface ClientAIRequest {
  prompt: string;
  taskId?: string;
  /** Conversation this message belongs to. If omitted the bridge creates one. */
  conversationId?: string;
  context?: Record<string, any>;
  files?: Array<{ path: string; content: string }>;
}

interface ClientToolResponse {
  callId: string;
  outcome: 'approved' | 'rejected' | 'modified';
  modifiedArgs?: Record<string, any>;
}

interface ClientFileSync {
  action: 'create' | 'update' | 'delete';
  path: string;
  content?: string;
}

// Server-to-client event types
interface ServerStreamChunk {
  taskId: string;
  type: 'text' | 'thought' | 'citation' | 'tool-update';
  content: any;
  timestamp: string;
}

/**
 * Per-generator schema vocabulary appended to the design-kind imprint.
 * Tells the AI the exact param names, types, units, and bounds it must
 * write. Keep TIGHT — every token is loaded every turn.
 */
function designGeneratorVocab(generator: string): string {
  if (generator === 'enclosure') {
    return (
      `\n[System — enclosure schema (.design/schema.json)]\n` +
      `Shape: { "$schema": "vibe-design/enclosure/v1", "type": "enclosure", "params": {...} }\n` +
      `params (all numbers, units = mm):\n` +
      `  width         20–500   outer footprint X\n` +
      `  height        10–500   outer footprint Y (total height)\n` +
      `  depth         10–500   outer footprint Z\n` +
      `  wallThickness 0.8–10   wall + floor thickness; printable floor ≥1.2\n` +
      `  cornerRadius  0–50     (optional, currently informational; reserved for fillets)\n` +
      `The generator clamps any out-of-range value to the nearest valid one. Reject the user's request rather than silently clamping if they ask for something out of bounds.\n` +
      `When the user uses inches/cm, convert to mm in the schema. Mention the conversion in your reply.\n`
    );
  }
  return '';
}

export class SocketToClaudeBridge {
  private io: SocketIOServer;
  private sessionManager: SessionManager;
  private runtimeManager: RuntimeManager;

  /** The runtime manager, so routes can read a project's dev-server output. */
  getRuntimeManager(): RuntimeManager {
    return this.runtimeManager;
  }
  private logger: Logger;
  private activeConnections: Map<string, Socket> = new Map();
  private activeProcesses: Map<string, ChildProcess> = new Map();
  private pendingToolConfirmations: Map<string, {
    resolve: (response: ClientToolResponse) => void;
    taskId: string;
  }> = new Map();

  constructor(io: SocketIOServer, sessionManager: SessionManager) {
    this.io = io;
    this.sessionManager = sessionManager;
    this.runtimeManager = new RuntimeManager(41000, 1000);
    this.logger = new Logger('SocketToClaudeBridge');
    this.setupRuntimeEvents();
    this.setupWorkspaceWatcher();
    this.setupSocketHandlers();
  }

  /**
   * Push a fresh file tree to every socket looking at a project whenever
   * anything on disk under it moves. Without this the tree only ever updated
   * in response to the browser asking, so files written by the AI, a build, or
   * an upload stayed invisible until a manual refresh.
   */
  private setupWorkspaceWatcher(): void {
    workspaceWatcher.setChangeHandler(async (key, workspace) => {
      const targets: Socket[] = [];
      for (const socket of this.activeConnections.values()) {
        const orgId = (socket as any).orgId;
        const projectName = (socket as any).projectName;
        if (`${orgId}/${projectName}` === key) targets.push(socket);
      }
      if (targets.length === 0) return;

      try {
        // Build the tree once and fan it out — it is the same payload for
        // every viewer of the project.
        const files = await fileService.getFileTree(workspace);
        for (const socket of targets) socket.emit('file:tree', { files });
        this.logger.debug(`Pushed file tree for ${key} to ${targets.length} socket(s)`);
      } catch (error) {
        this.logger.warn(`Failed to push file tree for ${key}: ${(error as Error).message}`);
      }
    });
  }

  private setupRuntimeEvents(): void {
    this.runtimeManager.on('runtimeStatus', (event) => {
      // Broadcast runtime status to the user whose project this is
      for (const [userId, socket] of this.activeConnections) {
        const orgId = (socket as any).orgId;
        const projectName = (socket as any).projectName;
        if (`${orgId}/${projectName}` === event.key) {
          socket.emit('runtime:status', event);
        }
      }
    });

    this.runtimeManager.on('runtimeOutput', (event) => {
      for (const [userId, socket] of this.activeConnections) {
        const orgId = (socket as any).orgId;
        const projectName = (socket as any).projectName;
        if (`${orgId}/${projectName}` === event.key) {
          socket.emit('runtime:output', { type: event.type, data: event.data });
          socket.emit('terminal:output', { source: 'runtime', type: event.type, data: event.data });
        }
      }
    });
  }

  private setupSocketHandlers(): void {
    this.io.on('connection', (socket: Socket) => {
      const userId = socket.handshake.auth.userId || socket.handshake.query.userId as string;
      const orgId = socket.handshake.auth.orgId || socket.handshake.query.orgId as string;
      const projectName = socket.handshake.auth.projectName || socket.handshake.query.projectName as string;
      // The user's AppMint JWT. Forwarded to SpinForge's /_partners/auth to
      // mint a per-customer sfc_ session for preview deploys — the same
      // exchange the HTTP deploy route runs off the Authorization header.
      // Kept in memory on the socket only; never persisted or logged.
      const customerToken = socket.handshake.auth.customerToken as string | undefined;

      if (!userId) {
        this.logger.warn('Connection attempt without userId');
        socket.disconnect();
        return;
      }

      if (!orgId || !projectName) {
        this.logger.warn(`Connection attempt without orgId/projectName from user ${userId}`);
        socket.emit('error', { message: 'orgId and projectName are required' });
        socket.disconnect();
        return;
      }

      this.logger.info(`User ${userId} connected via Socket.IO for project ${orgId}/${projectName}`);
      this.activeConnections.set(userId, socket);

      (socket as any).orgId = orgId;
      (socket as any).customerToken = customerToken;
      (socket as any).projectName = projectName;

      // AI Request
      socket.on('ai:request', async (data: ClientAIRequest) => {
        await this.handleAIRequest(socket, userId, data);
      });

      // Tool confirmation response from user
      socket.on('ai:tool_response', async (data: ClientToolResponse) => {
        await this.handleToolResponse(userId, data);
      });

      // Abort request
      socket.on('ai:abort', async (data: { taskId: string }) => {
        await this.handleAbort(userId, data.taskId);
      });

      // File operations
      socket.on('file:sync', async (data: ClientFileSync) => {
        await this.handleFileSync(socket, userId, data);
      });

      socket.on('file:tree', async () => {
        this.logger.info(`File tree requested by user ${userId}`);
        await this.handleGetFileTree(socket, userId);
      });

      socket.on('file:read', async (data: { path: string }) => {
        this.logger.info(`File read requested: ${data.path} by user ${userId}`);
        await this.handleReadFile(socket, userId, data.path);
      });

      socket.on('file:write', async (data: { path: string; content: string }) => {
        await this.handleWriteFile(socket, userId, data.path, data.content);
      });

      socket.on('file:create', async (data: { path: string; content?: string }) => {
        await this.handleCreateFile(socket, userId, data.path, data.content);
      });

      socket.on('file:createFolder', async (data: { path: string }) => {
        await this.handleCreateFolder(socket, userId, data.path);
      });

      socket.on('file:delete', async (data: { path: string }) => {
        await this.handleDeleteFile(socket, userId, data.path);
      });

      socket.on('file:rename', async (data: { oldPath: string; newPath: string }) => {
        await this.handleRenameFile(socket, userId, data.oldPath, data.newPath);
      });

      // Preview: build self-contained HTML for iframe srcdoc, or return runtime URL
      socket.on('preview:load', async (data?: { entry?: string }) => {
        await this.handlePreviewLoad(socket, userId, data?.entry);
      });

      // Runtime: start/stop dev server for non-HTML projects
      // `force` rebuilds; without it an existing preview is reused, so
      // opening the tab doesn't kick off a build every time.
      socket.on('runtime:start', async (data?: { force?: boolean }) => {
        await this.handleRuntimeStart(socket, userId, { force: !!data?.force });
      });

      socket.on('runtime:stop', async () => {
        const orgId = (socket as any).orgId;
        const projectName = (socket as any).projectName;
        await this.runtimeManager.stopRuntime(orgId, projectName);
      });

      socket.on('runtime:info', async () => {
        const orgId = (socket as any).orgId;
        const projectName = (socket as any).projectName;
        const info = this.runtimeManager.getRuntime(orgId, projectName);
        const projectType = await this.runtimeManager.detectProjectType(
          (await this.sessionManager.getSession(userId))?.workspace || ''
        );
        socket.emit('runtime:info', { projectType, ...info });
      });

      socket.on('session:info', async () => {
        await this.handleSessionInfo(socket, userId);
      });

      socket.on('disconnect', (reason: string) => {
        this.logger.info(`Socket ${socket.id} user ${userId} disconnected: ${reason} (transport=${socket.conn?.transport?.name})`);
        const watched = (socket as any).watchedWorkspace;
        if (watched) {
          workspaceWatcher.unwatch(watched.orgId, watched.projectName);
          (socket as any).watchedWorkspace = null;
        }
        this.handleDisconnect(userId);
      });

      socket.on('error', (error) => {
        this.logger.error(`Socket error for user ${userId}:`, error);
      });
    });
  }

  private async handleAIRequest(socket: Socket, userId: string, data: ClientAIRequest): Promise<void> {
    try {
      const orgId = (socket as any).orgId;
      const projectName = (socket as any).projectName;
      this.logger.info(`AI request from user ${userId}:`, { prompt: data.prompt.substring(0, 100) });

      // Get or create session
      let session = await this.sessionManager.getSession(userId);
      if (!session || session.orgId !== orgId || session.projectName !== projectName) {
        this.logger.info(`Creating/switching session for user ${userId} to project ${orgId}/${projectName}`);
        session = await this.sessionManager.createSession(userId, orgId, projectName);
        socket.emit('session:created', {
          sessionId: session.sessionId,
          workspace: session.workspace,
          orgId: session.orgId,
          projectName: session.projectName
        });
      }

      await this.sessionManager.updateActivity(userId);

      // Resolve conversation. Each ai:request is tied to exactly one
      // conversation; if the client didn't send one we create a new one.
      let conversation = data.conversationId
        ? await conversationService.getConversation(orgId, projectName, data.conversationId)
        : null;
      if (!conversation) {
        conversation = await conversationService.createConversation(orgId, projectName, {
          id: data.conversationId,
        });
        socket.emit('conversation:created', {
          conversation: this.summaryFromRecord(conversation),
        });
      }

      // Use this conversation's stored Claude session id (if any) for --resume
      session.claudeSessionId = conversation.claudeSessionId || undefined;

      const taskId = data.taskId || uuidv4();
      session.activeTaskId = taskId;

      // Persist user message immediately
      const userMessage: PersistedMessage = {
        id: `msg-${Date.now()}-user`,
        role: 'user',
        content: data.prompt,
        timestamp: new Date().toISOString(),
        taskId,
        status: 'complete',
      };
      await conversationService.appendMessage(orgId, projectName, conversation.id, userMessage);

      // Tell the client which conversation this turn belongs to (so it can
      // attach the streamed reply to the right thread, even if the client
      // didn't supply an id).
      socket.emit('ai:stream_start', { taskId, conversationId: conversation.id });

      // Notify working state
      socket.emit('ai:state_change', {
        taskId,
        state: 'working' as TaskState,
        message: 'Processing...',
        final: false
      });

      // Accumulate the assistant turn so we can persist it on stream end.
      // We also persist `claudeSessionId` once Claude reports it.
      const turn = {
        text: '' as string,
        thoughts: [] as string[],
      };

      try {
        await this.streamFromClaude(socket, session, data.prompt, taskId, turn);
      } catch (error) {
        if ((error as Error).message === 'Aborted') {
          this.logger.info(`Request ${taskId} was aborted`);
          socket.emit('ai:aborted', { taskId });
        } else {
          throw error;
        }
      } finally {
        this.activeProcesses.delete(taskId);

        // Persist the assistant turn (best-effort).
        try {
          const assistantMessage: PersistedMessage = {
            id: `msg-${Date.now()}-assistant`,
            role: 'assistant',
            content: turn.text,
            timestamp: new Date().toISOString(),
            taskId,
            thoughts: turn.thoughts.length ? turn.thoughts : undefined,
            status: 'complete',
          };
          await conversationService.appendMessage(
            orgId,
            projectName,
            conversation.id,
            assistantMessage,
          );
          // Save the Claude session id so the next turn resumes correctly.
          if (session.claudeSessionId && session.claudeSessionId !== conversation.claudeSessionId) {
            await conversationService.updateConversation(orgId, projectName, conversation.id, {
              claudeSessionId: session.claudeSessionId,
            });
          }
        } catch (persistErr) {
          this.logger.error('Failed to persist assistant turn:', persistErr);
        }

        socket.emit('ai:stream_end', { taskId, conversationId: conversation.id });
      }

    } catch (error) {
      this.logger.error(`Error handling AI request for user ${userId}:`, error);
      socket.emit('ai:error', {
        error: error instanceof Error ? error.message : 'Unknown error',
        timestamp: new Date().toISOString()
      });
    }
  }

  /** Compact a record into a summary for the wire. */
  private summaryFromRecord(record: { id: string; title: string; createdAt: string; updatedAt: string; messages: any[] }) {
    const firstUser = record.messages.find((m: any) => m.role === 'user');
    return {
      id: record.id,
      title: record.title,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      messageCount: record.messages.length,
      preview: firstUser?.content?.slice(0, 120),
    };
  }

  /**
   * Build the per-turn system imprint appended to every user prompt.
   * Carries the immutable facts (orgId, projectName, kind) plus the
   * non-negotiable rules for that kind. App-kind imprints auth + deploy
   * + HTML id rules; design-kind imprints schema-only output + generator
   * catalog. File-based context (.vibe/project.json, CLAUDE.md) gets
   * skimmed; prompt-appended text never does.
   */
  private async buildImprint(session: UserSession): Promise<string> {
    const identity = await projectIdentityService
      .read(session.workspace)
      .catch(() => null);
    const orgId = identity?.orgId ?? session.orgId;
    const projectName = identity?.projectName ?? session.projectName;
    const kind = identity?.kind ?? 'app';
    const ownerEmail = identity?.owner?.email ?? '';

    if (kind === 'design') {
      return this.buildDesignImprint({
        orgId,
        projectName,
        ownerEmail,
        generator: identity?.generator ?? null,
      });
    }

    return this.buildAppImprint({
      orgId,
      projectName,
      ownerEmail,
      audience: identity?.appAudience ?? 'customer',
      framework: identity?.framework ?? null,
    });
  }

  private buildAppImprint(ctx: {
    orgId: string;
    projectName: string;
    ownerEmail: string;
    audience: 'customer' | 'staff';
    framework?: string | null;
  }): string {
    const { orgId, projectName, ownerEmail, audience, framework } = ctx;

    const identityBlock =
      `\n\n[System — FIXED PROJECT IDENTITY. Do not guess or override.]\n` +
      `kind:        app\n` +
      `orgId:       ${orgId}\n` +
      `projectName: ${projectName}\n` +
      `appAudience: ${audience}   ← ${audience === 'customer' ? 'end-users of THIS app; use customer auth' : 'internal staff tool; user auth OK'}\n` +
      (ownerEmail ? `builder:     ${ownerEmail} (Vibe Studio owner, NOT the app\'s end user)\n` : '') +
      `Live URL:    https://${projectName}-${orgId}-appmint.spinforge.dev (only after Go live)\n` +
      `Preview URL: https://preview-${projectName}-${orgId}-appmint.spinforge.dev (where every build lands)\n` +
      `Full record: .vibe/project.json\n` +
      `\n` +
      `Whenever you call AppMint, the orgid header MUST be exactly "${orgId}". Never derive orgId from the project's brand or content.\n` +
      `\n` +
      `framework:   ${framework || 'NOT SET — set it now'}\n` +
      `You are the one scaffolding this project, so you know what it is. Whenever you create or change its stack, write the value to "framework" in .vibe/project.json. Use one of: static, vite-react, next, flutter-web, node. Deploys read this to choose how to build; a wrong or missing value builds the project the wrong way.\n`;

    const authRule =
      `\n[System — AppMint auth]\n` +
      `Two identity models, NOT interchangeable:\n` +
      `  • Customer — end-users of apps built here. POST /profile/customer/signin, POST /profile/customer/signup.\n` +
      `  • User (staff) — AppMint admin console only. POST /profile/user/signin. Do NOT use in consumer apps.\n` +
      `Two auth methods:\n` +
      `  • Bearer JWT (after signin) — Authorization: Bearer <token>\n` +
      `  • API key (service-to-service) — x-api-key: <key>\n` +
      `This app's audience is "${audience}" → default to ${audience === 'customer' ? 'customer signin + Bearer' : 'user signin + Bearer'}. Verify live shape: curl https://appengine.appmint.io/discover/01-auth\n`;

    const deployRule =
      `\n[System — Deploying]\n` +
      `There is NO SpinForge CLI. Do not type spinforge deploy / login / whoami / watch / config — they do not exist.\n` +
      `Use your project tools instead — they are the only supported path:\n` +
      `  • create_project   — make a new dev env yourself; never tell the user to create one in the UI\n` +
      `  • list_projects    — what exists in this org\n` +
      `  • build_project    — build and publish. Always lands on the PREVIEW host; going live is the user's call, not yours\n` +
      `  • build_status     — poll the jobId build_project returned\n` +
      `  • build_logs       — the compiler/bundler output for a failed build; the job step log is only a summary\n` +
      `  • runtime_logs     — dev-server stdout/stderr and exit code. A blank preview page is NOT a diagnosis; read this\n` +
      `  • list_builds      — history, including why an earlier build failed\n` +
      `After you scaffold or change the app, build it and check build_status. A build that fails is your problem to fix, not something to hand back.\n` +
      `build_status reports each pipeline stage separately plus a "health" field. Stages succeeding is NOT the same as the app working: health "pending" means everything built and deployed but nothing is answering — usually a crash at startup. Do not call that done.\n` +
      `Never fabricate a deploy or claim a build succeeded without a status saying so; if a step fails, report the error verbatim.\n`;

    // AppMint is a multi-tenant SaaS and `orgId` above points at a REAL
    // tenant's live data. An agent exploring the API by calling it writes
    // into that tenant for real — which is how throwaway signups like
    // probe-booking-1@example.com ended up in a live customer list. Reading
    // is free; anything that changes the shape of the data, or puts a row in
    // it, is the user's decision and not the agent's.
    const dataRule =
      `\n[System — AppMint data: ASK BEFORE YOU CHANGE ANYTHING]\n` +
      `AppMint is a multi-tenant SaaS. orgId "${orgId}" is a REAL tenant holding REAL data that other people depend on. You are a guest in it.\n` +
      `\n` +
      `You must get the user's explicit permission, in this conversation, BEFORE any of the following:\n` +
      `  • Creating, renaming, or deleting a datatype / collection, or changing an existing one's fields, types, or indexes.\n` +
      `  • Adding a new field to a record shape that other records or code already rely on.\n` +
      `  • Deleting or bulk-updating records, or any write you cannot reverse.\n` +
      `  • Writing ANY record into a live collection — including test, sample, seed, placeholder, or "I'll clean it up after" data.\n` +
      `Permission means the user said yes to that specific change after you described it. A general "build me an app" is NOT permission. Your own judgement that it is obviously fine is NOT permission. Silence is NOT permission.\n` +
      `\n` +
      `To ask, stop and state plainly: what you want to change, which datatype/collection, whether it is reversible, and what happens if you do nothing. Then wait.\n` +
      `\n` +
      `Exploring the API is fine, but explore READ-ONLY: GET endpoints, schema/discovery endpoints, and documentation. Do NOT learn an endpoint's behaviour by calling it with real data and seeing what happens. If the only way to answer a question is to write something, that is a question for the user, not an experiment.\n` +
      `If you have already written something you should not have, say so immediately and name the exact records — do not quietly move on.\n`;

    const idRule =
      `\n[System — HTML IDs]\n` +
      `Every HTML element you create/modify must have a unique descriptive id (e.g. id="hero-heading"). Required for the visual selector.\n`;

    return identityBlock + authRule + dataRule + deployRule + idRule;
  }

  private buildDesignImprint(ctx: {
    orgId: string;
    projectName: string;
    ownerEmail: string;
    generator: string | null;
  }): string {
    const { orgId, projectName, ownerEmail, generator } = ctx;
    const gen = generator ?? 'enclosure';

    const identityBlock =
      `\n\n[System — FIXED PROJECT IDENTITY. Do not guess or override.]\n` +
      `kind:        design  ← parametric 3D model. NOT a runnable program.\n` +
      `orgId:       ${orgId}\n` +
      `projectName: ${projectName}\n` +
      `generator:   ${gen}\n` +
      (ownerEmail ? `builder:     ${ownerEmail}\n` : '') +
      `Full record: .vibe/project.json\n`;

    const schemaRule =
      `\n[System — How you work in a design project]\n` +
      `You DO NOT write Three.js code. You DO NOT manipulate meshes. You DO NOT import geometry libraries.\n` +
      `Your job is to read/write ONE file: .design/schema.json\n` +
      `The schema is a typed JSON object validated against the "${gen}" generator's JSON Schema (.design/schema.json's $schema field points to it).\n` +
      `A deterministic generator on the frontend reads the schema and produces the mesh. The viewport auto-renders on save.\n` +
      `\n` +
      `Loop:\n` +
      `  1. Read .design/schema.json\n` +
      `  2. Discuss the change with the user; reason about constraints out loud\n` +
      `  3. Write the updated schema back to .design/schema.json (preserve unchanged fields)\n` +
      `  4. Tell the user what changed and what the user should see in the viewport\n`;

    const generatorVocab = designGeneratorVocab(gen);

    const constraintRule =
      `\n[System — Engineering constraints]\n` +
      `The generator owns engineering rules (wall thickness floors, draft angles, clearances, weight estimates). You do NOT invent them.\n` +
      `If the user asks for something that would violate a constraint, name the constraint, propose the closest valid value, and ask before forcing it.\n` +
      `When uncertain about a parameter's range, prefer the schema's documented bounds over guessing.\n`;

    const exportRule =
      `\n[System — Export]\n` +
      `There is no "deploy" in a design project. Outputs are mesh files: GLB (default), STL (3D print), OBJ.\n` +
      `Users export from the viewport toolbar. Do not attempt CLI exports.\n`;

    return identityBlock + schemaRule + generatorVocab + constraintRule + exportRule;
  }

  /**
   * Write the MCP server config the agent's CLI loads, once per process.
   *
   * The config is static — everything session-specific (org, project, token)
   * travels in the spawn environment instead, so one file serves every user.
   */
  private mcpConfigPath?: string;

  private async ensureMcpConfig(): Promise<string> {
    if (this.mcpConfigPath) return this.mcpConfigPath;

    const here = path.dirname(fileURLToPath(import.meta.url));
    const server = path.resolve(here, '../mcp/project-tools.mjs');
    const dir = path.resolve(process.cwd(), 'data');
    const file = path.join(dir, 'mcp-project-tools.json');

    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      file,
      JSON.stringify({ mcpServers: { vibe: { command: 'node', args: [server] } } }, null, 2),
    );
    this.mcpConfigPath = file;
    this.logger.info(`MCP project tools registered from ${server}`);
    return file;
  }

  private async streamFromClaude(
    socket: Socket,
    session: UserSession,
    prompt: string,
    taskId: string,
    turn?: { text: string; thoughts: string[] },
  ): Promise<void> {
    const claudePath = config.session.claudeExecutablePath;

    // Imprint project identity + fixed rules on every turn. File-based
    // context gets skimmed; prompt-appended context never does.
    const imprint = await this.buildImprint(session);
    const fullPrompt = prompt + imprint;

    // Project tools. Without these the agent can only write files and wait —
    // it cannot create the project it is working in, build it, or find out
    // whether what it wrote compiles. Identity is passed through the
    // environment so the agent never handles the user's token itself.
    const mcpConfig = await this.ensureMcpConfig();

    // Build claude CLI arguments
    const args: string[] = [
      '-p', fullPrompt,
      '--output-format', 'stream-json',
      '--max-turns', config.claude.maxTurns.toString(),
      '--verbose',
      '--dangerously-skip-permissions',
      '--mcp-config', mcpConfig,
    ];

    // Continue previous conversation if we have a session ID
    if (session.claudeSessionId) {
      args.push('--resume', session.claudeSessionId);
    }

    // Set model if configured
    if (config.claude.model) {
      args.push('--model', config.claude.model);
    }

    this.logger.info(`Spawning claude CLI in ${session.workspace}`, { args: args.join(' ') });

    const claudeProcess = spawn(claudePath, args, {
      cwd: session.workspace,
      env: {
        ...process.env,
        // Ensure ANTHROPIC_API_KEY is available
        ANTHROPIC_API_KEY: process.env['ANTHROPIC_API_KEY'] || '',
        // Read by the project-tools MCP server, not by the agent.
        SM_URL: `http://localhost:${config.server.port}`,
        SM_ORG_ID: session.orgId,
        SM_PROJECT_NAME: session.projectName,
        SM_CUSTOMER_TOKEN: ((socket as any).customerToken as string) || '',
        SM_CUSTOMER_ID: ((socket as any).customerId as string) || session.orgId,
      },
      stdio: ['pipe', 'pipe', 'pipe']
    });

    // Track active process for abort support
    this.activeProcesses.set(taskId, claudeProcess);
    session.activeProcess = claudeProcess;

    return new Promise<void>((resolve, reject) => {
      let stdoutBuffer = '';
      let stderrOutput = '';

      claudeProcess.stdout?.on('data', (chunk: Buffer) => {
        const raw = chunk.toString();
        stdoutBuffer += raw;

        // Pipe raw output to terminal
        socket.emit('terminal:output', { source: 'claude', type: 'stdout', data: raw });

        // Parse newline-delimited JSON
        const lines = stdoutBuffer.split('\n');
        stdoutBuffer = lines.pop() || '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;

          try {
            const event = JSON.parse(trimmed) as any;
            this.processClaudeEvent(socket, session, event, taskId, turn);
          } catch (err) {
            // Not JSON — could be plain text output, emit as text
            if (trimmed) {
              this.logger.debug(`Non-JSON stdout: ${trimmed}`);
            }
          }
        }
      });

      claudeProcess.stderr?.on('data', (chunk: Buffer) => {
        const output = chunk.toString();
        stderrOutput += output;
        this.logger.debug(`[${session.sessionId}] claude stderr: ${output}`);
        socket.emit('terminal:output', { source: 'claude', type: 'stderr', data: output });
      });

      claudeProcess.on('close', (code: number | null) => {
        // Process remaining buffer
        if (stdoutBuffer.trim()) {
          try {
            const event = JSON.parse(stdoutBuffer.trim()) as any;
            this.processClaudeEvent(socket, session, event, taskId, turn);
          } catch {
            // Ignore parse errors on final buffer
          }
        }

        session.activeProcess = undefined;

        if (code === 0 || code === null) {
          // Emit completed state
          socket.emit('ai:state_change', {
            taskId,
            state: 'completed' as TaskState,
            final: true
          });
          resolve();
        } else {
          const errorMsg = stderrOutput || `Claude process exited with code ${code}`;
          this.logger.error(`Claude process failed for task ${taskId}: ${errorMsg}`);
          socket.emit('ai:state_change', {
            taskId,
            state: 'failed' as TaskState,
            message: errorMsg,
            final: true
          });
          reject(new Error(errorMsg));
        }
      });

      claudeProcess.on('error', (error: Error) => {
        session.activeProcess = undefined;
        this.logger.error(`Claude process error for task ${taskId}:`, error);
        reject(error);
      });
    });
  }

  private processClaudeEvent(
    socket: Socket,
    session: UserSession,
    event: any,
    taskId: string,
    turn?: { text: string; thoughts: string[] },
  ): void {
    this.logger.debug(`Claude event: ${event.type}/${event.subtype || ''}`, {
      data: JSON.stringify(event).substring(0, 200)
    });

    switch (event.type) {
      case 'system':
        // Init event with session_id
        if (event.subtype === 'init' && event.session_id) {
          session.claudeSessionId = event.session_id;
          this.logger.info(`Claude session started: ${event.session_id}`);
        }
        break;

      case 'assistant':
        // Format: {"type":"assistant","message":{"content":[{"type":"text","text":"..."},{"type":"tool_use",...}]}}
        this.handleAssistantMessage(socket, event.message, taskId, turn);
        break;

      case 'user':
        // Tool results from Claude - contains tool_result content blocks
        // We can emit these as tool-update completions
        if (event.message?.content) {
          for (const block of event.message.content) {
            if (block.type === 'tool_result') {
              socket.emit('ai:chunk', {
                taskId,
                type: 'tool-update',
                content: {
                  toolUseId: block.tool_use_id,
                  result: typeof block.content === 'string' ? block.content.substring(0, 500) : '',
                  status: 'completed'
                },
                timestamp: new Date().toISOString()
              } as ServerStreamChunk);
            }
          }
        }
        break;

      case 'result':
        // Final result: {"type":"result","subtype":"success","result":"...","session_id":"...","duration_ms":...}
        if (event.session_id) {
          session.claudeSessionId = event.session_id;
        }

        this.logger.info(`Claude result for task ${taskId}:`, {
          cost: event.cost_usd,
          duration: event.duration_ms,
          turns: event.num_turns,
          error: event.is_error
        });

        // `result` repeats the final assistant text that we have already
        // streamed block-by-block from the `assistant` events. Emitting and
        // accumulating it again printed — and persisted — every answer twice,
        // so a reply ended and then restarted from its first word.
        //
        // It is still the only source when nothing streamed (a turn that ends
        // in tool use only, or one where Claude returns just a result), so
        // fall back to it when we have collected no text of our own.
        const streamedText = turn ? turn.text.length > 0 : false;
        if (event.result && typeof event.result === 'string' && !streamedText) {
          if (turn) turn.text += event.result;
          socket.emit('ai:chunk', {
            taskId,
            type: 'text',
            content: event.result,
            timestamp: new Date().toISOString()
          } as ServerStreamChunk);
        }

        socket.emit('ai:usage', {
          taskId,
          costUsd: event.cost_usd,
          durationMs: event.duration_ms,
          durationApiMs: event.duration_api_ms,
          numTurns: event.num_turns,
          timestamp: new Date().toISOString()
        });
        break;

      default:
        this.logger.debug(`Unknown claude event type: ${event.type}`);
    }
  }

  private handleAssistantMessage(
    socket: Socket,
    message: any,
    taskId: string,
    turn?: { text: string; thoughts: string[] },
  ): void {
    if (!message?.content) return;

    for (const block of message.content) {
      switch (block.type) {
        case 'text':
          if (block.text) {
            if (turn) turn.text += block.text;
            socket.emit('ai:chunk', {
              taskId,
              type: 'text',
              content: block.text,
              timestamp: new Date().toISOString()
            } as ServerStreamChunk);
          }
          break;

        case 'thinking':
          if (block.thinking) {
            if (turn) turn.thoughts.push(block.thinking);
            socket.emit('ai:chunk', {
              taskId,
              type: 'thought',
              content: block.thinking,
              timestamp: new Date().toISOString()
            } as ServerStreamChunk);
          }
          break;

        case 'tool_use':
          socket.emit('ai:chunk', {
            taskId,
            type: 'tool-update',
            content: {
              toolName: block.name,
              args: block.input,
              id: block.id,
              status: 'running'
            },
            timestamp: new Date().toISOString()
          } as ServerStreamChunk);
          break;
      }
    }
  }

  private async handleToolResponse(_userId: string, data: ClientToolResponse): Promise<void> {
    const pending = this.pendingToolConfirmations.get(data.callId);
    if (pending) {
      pending.resolve(data);
      this.pendingToolConfirmations.delete(data.callId);
    }
  }

  private async handleAbort(userId: string, taskId: string): Promise<void> {
    const process = this.activeProcesses.get(taskId);
    if (process && !process.killed) {
      process.kill('SIGTERM');
      this.activeProcesses.delete(taskId);
      this.logger.info(`Aborted task ${taskId} for user ${userId}`);
    }
  }

  // ===== File Operations (unchanged) =====

  private async handleFileSync(socket: Socket, userId: string, data: ClientFileSync): Promise<void> {
    try {
      const session = await this.sessionManager.getSession(userId);
      if (!session) {
        socket.emit('file:error', { error: 'No active session', path: data.path });
        return;
      }

      switch (data.action) {
        case 'create':
        case 'update':
          await fileService.writeFile(session.workspace, data.path, data.content || '');
          socket.emit('file:synced', { action: data.action, path: data.path });
          break;
        case 'delete':
          await fileService.delete(session.workspace, data.path);
          socket.emit('file:synced', { action: data.action, path: data.path });
          break;
      }

      this.logger.info(`File sync ${data.action}: ${data.path} for user ${userId}`);
    } catch (error) {
      this.logger.error(`File sync error for user ${userId}:`, error);
      socket.emit('file:error', { error: (error as Error).message, path: data.path });
    }
  }

  private async handleGetFileTree(socket: Socket, userId: string): Promise<void> {
    try {
      const orgId = (socket as any).orgId;
      const projectName = (socket as any).projectName;
      let session = await this.sessionManager.getSession(userId);

      if (!session || session.orgId !== orgId || session.projectName !== projectName) {
        this.logger.info(`Creating/switching session for user ${userId} to project ${orgId}/${projectName}`);
        session = await this.sessionManager.createSession(userId, orgId, projectName);
        await fileService.initializeWorkspace(session.workspace);
        socket.emit('session:created', {
          sessionId: session.sessionId,
          workspace: session.workspace,
          orgId: session.orgId,
          projectName: session.projectName
        });
      }

      // Ensure selector is injected into the project
      const serverUrl = `http://localhost:${config.server.port}`;
      await fileService.ensureSelectorInProject(session.workspace, serverUrl).catch(() => {});

      // The workspace path is only known once the session exists, so this is
      // the first safe point to start watching. Repeat calls just bump the
      // refcount, and the matching unwatch happens on disconnect.
      const watched = (socket as any).watchedWorkspace;
      if (!watched || watched.orgId !== orgId || watched.projectName !== projectName) {
        // Switching projects on a live socket: release the old watch first so
        // its refcount can reach zero.
        if (watched) workspaceWatcher.unwatch(watched.orgId, watched.projectName);
        (socket as any).watchedWorkspace = { orgId, projectName };
        workspaceWatcher.watch(orgId, projectName, session.workspace);
      }

      const files = await fileService.getFileTree(session.workspace);
      socket.emit('file:tree', { files });
      this.logger.debug(`File tree sent for user ${userId}, project ${projectName}`);
    } catch (error) {
      this.logger.error(`Failed to get file tree for user ${userId}:`, error);
      socket.emit('file:error', { error: (error as Error).message });
    }
  }

  private async handleReadFile(socket: Socket, userId: string, filePath: string): Promise<void> {
    try {
      const orgId = (socket as any).orgId;
      const projectName = (socket as any).projectName;
      let session = await this.sessionManager.getSession(userId);

      if (!session || session.orgId !== orgId || session.projectName !== projectName) {
        this.logger.info(`Creating/switching session for user ${userId} to project ${orgId}/${projectName}`);
        session = await this.sessionManager.createSession(userId, orgId, projectName);
        await fileService.initializeWorkspace(session.workspace);
        socket.emit('session:created', {
          sessionId: session.sessionId,
          workspace: session.workspace,
          orgId: session.orgId,
          projectName: session.projectName
        });
      }

      const fileContent = await fileService.readFile(
        session.workspace,
        filePath,
        this.publicPreviewBase(socket, orgId, projectName),
      );
      socket.emit('file:content', fileContent);
      this.logger.info(`File content sent: ${filePath} for user ${userId}`);
    } catch (error) {
      this.logger.error(`Failed to read file ${filePath} for user ${userId}:`, error);
      socket.emit('file:error', { error: (error as Error).message, path: filePath });
    }
  }

  private async handleWriteFile(socket: Socket, userId: string, filePath: string, content: string): Promise<void> {
    try {
      const session = await this.sessionManager.getSession(userId);
      if (!session) {
        socket.emit('file:error', { error: 'No active session', path: filePath });
        return;
      }

      await fileService.writeFile(session.workspace, filePath, content);
      socket.emit('file:saved', { path: filePath });
      this.logger.debug(`File saved: ${filePath} for user ${userId}`);
    } catch (error) {
      this.logger.error(`Failed to write file ${filePath} for user ${userId}:`, error);
      socket.emit('file:error', { error: (error as Error).message, path: filePath });
    }
  }

  private async handleCreateFile(socket: Socket, userId: string, filePath: string, content?: string): Promise<void> {
    try {
      const session = await this.sessionManager.getSession(userId);
      if (!session) {
        socket.emit('file:error', { error: 'No active session', path: filePath });
        return;
      }

      const newFile = await fileService.createFile(session.workspace, filePath, content || '');
      socket.emit('file:created', newFile);
      this.logger.info(`File created: ${filePath} for user ${userId}`);
    } catch (error) {
      this.logger.error(`Failed to create file ${filePath} for user ${userId}:`, error);
      socket.emit('file:error', { error: (error as Error).message, path: filePath });
    }
  }

  private async handleCreateFolder(socket: Socket, userId: string, folderPath: string): Promise<void> {
    try {
      const session = await this.sessionManager.getSession(userId);
      if (!session) {
        socket.emit('file:error', { error: 'No active session', path: folderPath });
        return;
      }

      const newFolder = await fileService.createFolder(session.workspace, folderPath);
      socket.emit('file:created', newFolder);
      this.logger.info(`Folder created: ${folderPath} for user ${userId}`);
    } catch (error) {
      this.logger.error(`Failed to create folder ${folderPath} for user ${userId}:`, error);
      socket.emit('file:error', { error: (error as Error).message, path: folderPath });
    }
  }

  private async handleDeleteFile(socket: Socket, userId: string, targetPath: string): Promise<void> {
    try {
      const session = await this.sessionManager.getSession(userId);
      if (!session) {
        socket.emit('file:error', { error: 'No active session', path: targetPath });
        return;
      }

      await fileService.delete(session.workspace, targetPath);
      socket.emit('file:deleted', { path: targetPath });
      this.logger.info(`Deleted: ${targetPath} for user ${userId}`);
    } catch (error) {
      this.logger.error(`Failed to delete ${targetPath} for user ${userId}:`, error);
      socket.emit('file:error', { error: (error as Error).message, path: targetPath });
    }
  }

  private async handleRenameFile(socket: Socket, userId: string, oldPath: string, newPath: string): Promise<void> {
    try {
      const session = await this.sessionManager.getSession(userId);
      if (!session) {
        socket.emit('file:error', { error: 'No active session', path: oldPath });
        return;
      }

      const renamedFile = await fileService.rename(session.workspace, oldPath, newPath);
      socket.emit('file:renamed', { oldPath, newPath, file: renamedFile });
      this.logger.info(`Renamed: ${oldPath} -> ${newPath} for user ${userId}`);
    } catch (error) {
      this.logger.error(`Failed to rename ${oldPath} for user ${userId}:`, error);
      socket.emit('file:error', { error: (error as Error).message, path: oldPath });
    }
  }

  /**
   * Absolute origin for this project's live preview route, e.g.
   * "https://sm.spinforge.dev/preview/demo/docdev/".
   *
   * Derived from the handshake rather than configuration: `host` is whatever
   * the browser actually dialled, so this stays correct on localhost, on a LAN
   * IP and behind Cloudflare without anyone setting a PUBLIC_URL. Behind a
   * proxy the scheme only survives in x-forwarded-proto, which may carry a
   * comma-separated chain — the first entry is the client-facing one.
   *
   * Returns undefined when there's no Host header, and the caller falls back
   * to inlining images.
   */
  private publicPreviewBase(socket: Socket, orgId: string, projectName: string): string | undefined {
    const path = `/preview/${encodeURIComponent(orgId)}/${encodeURIComponent(projectName)}/`;

    // 1. An explicitly configured public URL always wins.
    if (config.server.publicUrl) {
      return `${config.server.publicUrl.replace(/\/+$/, '')}${path}`;
    }

    const headers = socket.handshake.headers || {};
    const first = (v: string | string[] | undefined): string =>
      (Array.isArray(v) ? v[0] : v || '').split(',')[0]!.trim();

    // 2. x-forwarded-host carries the name the BROWSER used. Plain `host` is
    //    rewritten to the internal target by the tunnel in front of us
    //    (observed as 192.168.88.180:5600), which no browser can reach — so
    //    the forwarded value has to be preferred, not used as the fallback.
    const host = first(headers['x-forwarded-host']) || first(headers['host']);
    if (!host) return undefined;

    const proto = first(headers['x-forwarded-proto'])
      || (socket.handshake.secure ? 'https' : 'http');

    return `${proto}://${host}${path}`;
  }

  private async handlePreviewLoad(socket: Socket, userId: string, entry?: string): Promise<void> {
    try {
      const orgId = (socket as any).orgId;
      const projectName = (socket as any).projectName;
      let session = await this.sessionManager.getSession(userId);

      if (!session || session.orgId !== orgId || session.projectName !== projectName) {
        session = await this.sessionManager.createSession(userId, orgId, projectName);
      }

      // Detect project type
      const projectType = await this.runtimeManager.detectProjectType(session.workspace);

      if (projectType === 'html' || projectType === 'unknown') {
        // Serve as self-contained HTML via srcdoc, with media loaded live.
        const previewBase = this.publicPreviewBase(socket, orgId, projectName);
        const result = await fileService.buildPreview(
          session.workspace,
          entry || 'index.html',
          previewBase,
        );
        socket.emit('preview:content', { ...result, projectType, mode: 'srcdoc', previewBase });
        this.logger.debug(`Preview built (HTML) for user ${userId}, title: ${result.title}`);
      } else {
        // Non-HTML project — check if runtime is running
        const runtime = this.runtimeManager.getRuntime(orgId, projectName);

        if (runtime && runtime.status === 'running' && runtime.url) {
          // Runtime already running — send URL
          socket.emit('preview:content', {
            html: '',
            title: projectName,
            projectType,
            mode: 'url',
            url: runtime.url,
            port: runtime.port,
          });
        } else {
          // Runtime not running — tell frontend it needs to start
          socket.emit('preview:content', {
            html: '',
            title: projectName,
            projectType,
            mode: 'needs-runtime',
            status: runtime?.status || 'stopped',
          });
        }
      }
    } catch (error) {
      this.logger.error(`Failed to build preview for user ${userId}:`, error);
      socket.emit('preview:error', { error: (error as Error).message });
    }
  }

  private async handleRuntimeStart(
    socket: Socket,
    userId: string,
    opts: { force?: boolean } = {},
  ): Promise<void> {
    const force = !!opts.force;
    try {
      const orgId = (socket as any).orgId;
      const projectName = (socket as any).projectName;
      let session = await this.sessionManager.getSession(userId);

      if (!session || session.orgId !== orgId || session.projectName !== projectName) {
        session = await this.sessionManager.createSession(userId, orgId, projectName);
      }

      socket.emit('runtime:status', { status: 'starting', key: `${orgId}/${projectName}` });

      // Inject selector loader into the project's index.html so it works with the dev server
      const serverUrl = `http://localhost:${config.server.port}`;
      await fileService.ensureSelectorInProject(session.workspace, serverUrl);

      // Send the workspace to SpinForge and show whatever URL comes back.
      // Railpack works out how to build it, so there is nothing to classify
      // here — every project type takes the same path.
      const projectType = await this.runtimeManager.detectProjectType(session.workspace);
      const customerToken = (socket as any).customerToken as string | undefined;
      const { deployProviders } = await import('./deploy.service.js');
      if (customerToken) {
        const provider = deployProviders['spinforge']!;
        const previewDomain = `preview-${provider.domainFor(orgId, projectName)}`;
        const previewUrl = `https://${previewDomain}`;

        // Opening Preview shouldn't rebuild. If the last build is already
        // serving, show it — a container build is minutes of waiting to
        // arrive at the page that was already there. `force` is how the user
        // asks for a fresh one.
        if (!force) {
          const alreadyUp = await fetch(previewUrl, {
            redirect: 'follow',
            signal: AbortSignal.timeout(5000),
          })
            .then((r) => r.status > 0 && r.status < 500)
            .catch(() => false);

          if (alreadyUp) {
            socket.emit('preview:content', {
              html: '',
              title: projectName,
              projectType,
              mode: 'url',
              url: previewUrl,
            });
            socket.emit('runtime:status', {
              status: 'running',
              key: `${orgId}/${projectName}`,
              url: previewUrl,
              message: 'Showing the last build',
            });
            return;
          }
        }

        // AppMint publishes this project's hostnames; without them the deploy
        // falls back to a name we invent, which is how a preview ended up on
        // a hostname that matched nothing, while AppMint had it as
        // preview-test-nestjs-localhost-dev.appmint.app. The HTTP deploy route
        // already reads these — the socket path did not.
        let devEnv: { productionUrl?: string; domains?: string[]; config?: Record<string, any> } | null = null;
        try {
          const host = process.env['APPMINT_HOST'] || 'https://appengine.appmint.io';
          const r = await fetch(
            `${host}/dev-env/get-spinforge/${encodeURIComponent(projectName)}`,
            { headers: { Authorization: `Bearer ${customerToken}`, orgid: orgId } },
          );
          if (r.ok) {
            const body: any = await r.json().catch(() => null);
            const data = body?.data || body;
            devEnv = {
              productionUrl: data?.productionUrl,
              domains: Array.isArray(data?.domains) ? data.domains : undefined,
              config: data?.config && typeof data.config === 'object' ? data.config : undefined,
            };
          }
        } catch {
          /* fall back to the derived hostname */
        }

        const result = await deployProviders['spinforge']!.deploy(
          {
            orgId,
            // Real project name — AppMint validates this, and a prefixed one
            // matches no dev-env. The preview lives on a prefixed *hostname*.
            projectName,
            // Preview is the default; a build never reaches production.
            target: 'preview',
            productionUrl: devEnv?.productionUrl,
            config: devEnv?.config,
            aliases: devEnv?.domains,
            projectType,
            workspacePath: session.workspace,
            customerId: orgId,
            customerToken,
          },
          // Forward every build step to the preview pane. Without this the
          // user watches a spinner for the length of a full build with no
          // indication anything is happening.
          (event) => {
            socket.emit('runtime:status', {
              status: event.status === 'error' ? 'error' : 'starting',
              key: `${orgId}/${projectName}`,
              step: event.step,
              message: event.message,
              error: event.error,
            });
          },
        );
        if (!result.success) {
          socket.emit('runtime:status', {
            status: 'error',
            key: `${orgId}/${projectName}`,
            error: result.error || 'Preview build failed',
            // Lets the client re-authenticate instead of showing a dead end.
            // Only set when AppMint refused this user's token.
            authInvalid: result.errorKind === 'validation-failed',
          });
          return;
        }
        socket.emit('preview:content', {
          html: '',
          title: projectName,
          projectType,
          mode: 'url',
          url: result.url,
        });
        return;
      }

      const info = await this.runtimeManager.startRuntime(session.workspace, orgId, projectName);

      if (info.status === 'running' && info.url) {
        socket.emit('preview:content', {
          html: '',
          title: projectName,
          projectType: info.projectType,
          mode: 'url',
          url: info.url,
          port: info.port,
        });
      } else if (info.status === 'error') {
        socket.emit('runtime:status', { status: 'error', error: info.error });
      }
    } catch (error) {
      this.logger.error(`Failed to start runtime for user ${userId}:`, error);
      socket.emit('runtime:status', { status: 'error', error: (error as Error).message });
    }
  }

  private async handleSessionInfo(socket: Socket, userId: string): Promise<void> {
    const session = await this.sessionManager.getSession(userId);

    if (session) {
      socket.emit('session:info', {
        sessionId: session.sessionId,
        status: session.status,
        workspace: session.workspace,
        claudeSessionId: session.claudeSessionId,
        createdAt: session.createdAt,
        lastActivity: session.lastActivity
      });
    } else {
      socket.emit('session:info', { status: 'no_session' });
    }
  }

  private handleDisconnect(userId: string): void {
    this.logger.info(`User ${userId} disconnected`);
    this.activeConnections.delete(userId);

    // Abort any active processes for this user
    for (const [taskId, proc] of this.activeProcesses.entries()) {
      if (!proc.killed) {
        proc.kill('SIGTERM');
      }
      this.activeProcesses.delete(taskId);
    }
  }

  async broadcastToUser(userId: string, event: string, data: any): Promise<void> {
    const socket = this.activeConnections.get(userId);
    if (socket) {
      socket.emit(event, data);
    }
  }

  getActiveConnections(): number {
    return this.activeConnections.size;
  }
}
