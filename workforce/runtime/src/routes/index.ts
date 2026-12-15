import { Application, Request, Response, NextFunction } from 'express';
import express from 'express';
import * as path from 'path';
import fs from 'fs-extra';
import type { Server as SocketIOServer } from 'socket.io';
import { SessionManager } from '../services/session-manager.service.js';
import { ResourceManager } from '../services/resource-manager.service.js';
import { SessionPersistence } from '../services/persistence.service.js';
import { SocketToClaudeBridge } from '../services/bridge.service.js';
import { fileService } from '../services/file.service.js';
import { conversationService } from '../services/conversation.service.js';
import { gitService } from '../services/git.service.js';
import { cohostService } from '../services/cohost.service.js';
import { deployProviders, resolveWorkspace } from '../services/deploy.service.js';
import { projectIdentityService } from '../services/project-identity.service.js';
import { deployJobs } from '../services/deploy-jobs.service.js';
import { plannerService, type PlannerDoc } from '../services/planner.service.js';
import archiver from 'archiver';
import config from '../config/config.js';

interface RouteServices {
  sessionManager: SessionManager;
  resourceManager: ResourceManager;
  persistence: SessionPersistence;
  bridge: SocketToClaudeBridge;
  /** Socket.IO server — used by endpoints that need to push updates to
   * connected clients (e.g., planner writes emit `planner:updated`). */
  io: SocketIOServer;
}

export function setupRoutes(app: Application, services: RouteServices): void {
  const { sessionManager, resourceManager, persistence, bridge, io } = services;

  /**
   * Emit a `planner:updated` socket event so frontends viewing the planner
   * for this project refresh immediately. Called after every successful
   * planner write (whole-doc PUT, per-card PATCH, log append, criterion flip).
   * Frontends filter by (orgId, projectName) so unrelated projects ignore it.
   */
  function emitPlannerUpdated(orgId: string, projectName: string): void {
    try {
      io.emit('planner:updated', { orgId, projectName, at: new Date().toISOString() });
    } catch (err: any) {
      // Emit failures should never block a write — swallow and log.
      console.warn('[planner] emit planner:updated failed:', err?.message);
    }
  }

  // Session management endpoints
  app.post('/api/sessions', async (req: Request, res: Response) => {
    try {
      const { userId, orgId, projectName, metadata } = req.body;

      if (!userId) {
        return res.status(400).json({ error: 'userId is required' });
      }
      if (!orgId) {
        return res.status(400).json({ error: 'orgId is required' });
      }
      if (!projectName) {
        return res.status(400).json({ error: 'projectName is required' });
      }

      const session = await resourceManager.requestSession({
        userId,
        orgId,
        projectName,
        metadata,
        priority: req.body.priority || 0
      });

      res.json({
        success: true,
        session: {
          sessionId: session.sessionId,
          workspace: session.workspace,
          status: session.status
        }
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Failed to create session'
      });
    }
  });

  app.get('/api/sessions/:userId', async (req: Request, res: Response) => {
    try {
      const session = await sessionManager.getSession(req.params.userId);
      
      if (!session) {
        return res.status(404).json({ error: 'Session not found' });
      }

      res.json({
        success: true,
        session: {
          sessionId: session.sessionId,
          workspace: session.workspace,
          status: session.status,
          createdAt: session.createdAt,
          lastActivity: session.lastActivity
        }
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Failed to get session'
      });
    }
  });

  app.delete('/api/sessions/:sessionId', async (req: Request, res: Response) => {
    try {
      await sessionManager.terminateSession(req.params.sessionId);
      res.json({ success: true, message: 'Session terminated' });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Failed to terminate session'
      });
    }
  });

  // Metrics and monitoring
  /**
   * Dev-server output for a project.
   *
   * The agent's only window into why the server it started is not running.
   * `errorsOnly` narrows to stderr, which is usually the whole story.
   */
  app.get('/api/runtime/:orgId/:projectName/logs', (req: Request, res: Response): void => {
    const { orgId, projectName } = req.params;
    const limit = Math.min(parseInt((req.query['limit'] as string) || '100', 10) || 100, 300);
    const errorsOnly = req.query['errorsOnly'] === 'true';
    const rm = bridge.getRuntimeManager();
    const info = rm.getRuntime(orgId!, projectName!);
    res.json({
      status: info?.status || 'stopped',
      url: info?.url || null,
      port: info?.port || null,
      error: info?.error,
      logs: rm.getLogs(orgId!, projectName!, { limit, errorsOnly }),
    });
  });

  app.get('/api/metrics', (req: Request, res: Response) => {
    const metrics = resourceManager.getMetrics();
    const queueStatus = resourceManager.getQueueStatus();
    
    res.json({
      metrics,
      queue: queueStatus,
      connections: bridge.getActiveConnections(),
      timestamp: new Date().toISOString()
    });
  });

  // Session persistence
  app.get('/api/sessions/:userId/state', async (req: Request, res: Response) => {
    try {
      const state = await persistence.loadSession(req.params.userId);
      
      if (!state) {
        return res.status(404).json({ error: 'Session state not found' });
      }

      res.json({ success: true, state });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Failed to load session state'
      });
    }
  });

  app.post('/api/sessions/:userId/state', async (req: Request, res: Response) => {
    try {
      const session = await sessionManager.getSession(req.params.userId);
      
      if (!session) {
        return res.status(404).json({ error: 'Session not found' });
      }

      await persistence.saveSession(session, req.body.context, req.body.history);
      res.json({ success: true, message: 'Session state saved' });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Failed to save session state'
      });
    }
  });

  // Resource management
  app.post('/api/resources/pause', async (req: Request, res: Response) => {
    try {
      await resourceManager.pauseQueue();
      res.json({ success: true, message: 'Queue paused' });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Failed to pause queue'
      });
    }
  });

  app.post('/api/resources/resume', async (req: Request, res: Response) => {
    try {
      await resourceManager.resumeQueue();
      res.json({ success: true, message: 'Queue resumed' });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Failed to resume queue'
      });
    }
  });

  app.patch('/api/resources/limits', async (req: Request, res: Response) => {
    try {
      await resourceManager.adjustLimits(req.body);
      res.json({ success: true, message: 'Resource limits updated' });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Failed to update limits'
      });
    }
  });

  // Project management endpoints (requires auth)
  // Create dev environment (checks quotas, creates workspace)
  app.post('/api/dev-envs', async (req: Request, res: Response): Promise<void> => {
    try {
      const { orgId, projectName, description, skipScaffold, kind: kindRaw, generator: generatorRaw, title } = req.body;
      if (!orgId || !projectName) {
        res.status(400).json({ error: 'orgId and projectName are required' });
        return;
      }

      // Register with AppMint first when the caller passes a token.
      //
      // AppMint owns a project's identity: SpinForge's partner auth resolves
      // `dev-env/get-spinforge/<projectName>` against it on every deploy, so a
      // workspace with no AppMint record builds fine and then fails at the
      // first deploy with "Partner did not allow this customer".
      //
      // The studio does this itself before calling here, so it sends no token
      // and this is skipped. The agent's create_project tool has no other way
      // to register, which is what this is for. "Already exists" is success —
      // reattaching a workspace to an existing record is legitimate.
      const creatorToken = bearerFrom(req);
      if (creatorToken) {
        const appmintHost = process.env['APPMINT_HOST'] || 'https://appengine.appmint.io';
        const r = await fetch(`${appmintHost}/dev-env/create`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${creatorToken}`,
            'Content-Type': 'application/json',
            orgid: orgId,
          },
          body: JSON.stringify({
            name: projectName,
            title: title || projectName,
            description: description || '',
          }),
        }).catch((err: any) => ({ ok: false, status: 0, text: async () => err?.message || 'unreachable' }) as any);

        if (!r.ok) {
          const detail = await r.text().catch(() => '');
          if (!/exist|conflict/i.test(detail) && r.status !== 409) {
            res.status(r.status === 0 ? 502 : r.status).json({
              error: `AppMint refused to create the dev env: ${detail || `HTTP ${r.status}`}`,
            });
            return;
          }
        }
      }

      const kind: 'app' | 'design' = kindRaw === 'design' ? 'design' : 'app';
      const generator: string | null =
        kind === 'design' && typeof generatorRaw === 'string' && generatorRaw.trim()
          ? generatorRaw.trim()
          : kind === 'design'
            ? 'enclosure'
            : null;

      // If the user provided a description (i.e. told us what to build), skip
      // the HTML starter files so the AI can scaffold the right framework.
      // Design kind ignores this — it has its own scaffold path.
      const shouldSkipScaffold =
        kind === 'app' &&
        (skipScaffold === true ||
          (typeof description === 'string' && description.trim().length > 0));

      // Check how many dev envs this org already has
      const existing = await fileService.listProjects(config.session.workspaceBasePath, orgId);

      // TODO: In production, fetch plan limits from AppMint API
      // For now, use a configurable default limit
      const maxDevEnvs = parseInt(process.env['MAX_DEV_ENVS_PER_ORG'] || '10', 10);
      if (existing.length >= maxDevEnvs) {
        res.status(403).json({
          error: `Your plan allows a maximum of ${maxDevEnvs} dev environments. Current: ${existing.length}. Upgrade your plan to create more.`
        });
        return;
      }

      // Check if already exists
      const alreadyExists = existing.some(p => p.name === projectName);
      if (alreadyExists) {
        res.status(409).json({ error: `Dev environment "${projectName}" already exists` });
        return;
      }

      // Create workspace directory
      const workspacePath = path.join(config.session.workspaceBasePath, orgId, projectName);
      await fs.ensureDir(workspacePath);
      await fileService.initializeWorkspace(workspacePath, {
        skipScaffold: shouldSkipScaffold,
        kind,
        ...(generator ? { generator } : {}),
      });

      // Stamp the permanent project identity so the AI never has to guess.
      const ownerEmail =
        (typeof (req.body as any)?.ownerEmail === 'string' && (req.body as any).ownerEmail) ||
        null;
      await projectIdentityService.ensure(workspacePath, {
        orgId,
        projectName,
        owner: ownerEmail ? { email: ownerEmail, type: 'builder' } : null,
        kind,
        generator,
      });

      res.json({ success: true, name: projectName, kind, generator });
    } catch (error) {
      res.status(500).json({ error: 'Failed to create dev environment' });
    }
  });

  // Delete a local dev environment workspace folder. Used to prune local-only
  // dev envs that no longer exist on the AppMint server.
  // ── Project Planner ──────────────────────────────────────────────
  // Per-project blueprint stored in .vibe/planner.json with an auto-generated
  // .vibe/planner.md mirror. See services/planner.service.ts for details.

  function resolvePlannerWorkspace(orgId: string, projectName: string): string | null {
    const baseOrgPath = path.resolve(config.session.workspaceBasePath, orgId);
    const workspacePath = path.resolve(baseOrgPath, projectName);
    if (!workspacePath.startsWith(baseOrgPath + path.sep)) return null;
    return workspacePath;
  }

  app.get('/api/planner/:orgId/:projectName', async (req: Request, res: Response): Promise<void> => {
    try {
      const { orgId, projectName } = req.params;
      if (!orgId || !projectName) {
        res.status(400).json({ error: 'orgId and projectName are required' });
        return;
      }
      const workspacePath = resolvePlannerWorkspace(orgId, projectName);
      if (!workspacePath) {
        res.status(400).json({ error: 'Invalid project name' });
        return;
      }
      const doc = await plannerService.read(workspacePath);
      res.json({ success: true, planner: doc });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to read planner' });
    }
  });

  app.put('/api/planner/:orgId/:projectName', async (req: Request, res: Response): Promise<void> => {
    try {
      const { orgId, projectName } = req.params;
      if (!orgId || !projectName) {
        res.status(400).json({ error: 'orgId and projectName are required' });
        return;
      }
      const workspacePath = resolvePlannerWorkspace(orgId, projectName);
      if (!workspacePath) {
        res.status(400).json({ error: 'Invalid project name' });
        return;
      }
      if (!(await fs.pathExists(workspacePath))) {
        res.status(404).json({ error: 'Workspace not found' });
        return;
      }
      const doc = req.body as PlannerDoc;
      if (!doc || !Array.isArray(doc.cards)) {
        res.status(400).json({ error: 'Invalid planner doc — expected { cards, edges }' });
        return;
      }
      const saved = await plannerService.write(workspacePath, doc);
      emitPlannerUpdated(orgId, projectName);
      res.json({ success: true, planner: saved });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Failed to save planner' });
    }
  });

  // Partial-update a card. The AI uses this to flip status/collapsed/etc.
  // without having to read-modify-write the whole doc.
  app.patch(
    '/api/planner/:orgId/:projectName/cards/:cardId',
    async (req: Request, res: Response): Promise<void> => {
      try {
        const { orgId, projectName, cardId } = req.params;
        if (!orgId || !projectName || !cardId) {
          res.status(400).json({ error: 'orgId, projectName and cardId are required' });
          return;
        }
        const workspacePath = resolvePlannerWorkspace(orgId, projectName);
        if (!workspacePath) {
          res.status(400).json({ error: 'Invalid project name' });
          return;
        }
        if (!(await fs.pathExists(workspacePath))) {
          res.status(404).json({ error: 'Workspace not found' });
          return;
        }
        const patch = req.body || {};
        const saved = await plannerService.patchCard(workspacePath, cardId, patch);
        emitPlannerUpdated(orgId, projectName);
        res.json({ success: true, planner: saved });
      } catch (err: any) {
        res.status(500).json({ error: err?.message || 'Failed to patch card' });
      }
    },
  );

  // Append a log entry to a card atomically. The AI posts updates here
  // as it works on a card — the frontend shows them in the Logs tab.
  app.post(
    '/api/planner/:orgId/:projectName/cards/:cardId/logs',
    async (req: Request, res: Response): Promise<void> => {
      try {
        const { orgId, projectName, cardId } = req.params;
        if (!orgId || !projectName || !cardId) {
          res.status(400).json({ error: 'orgId, projectName and cardId are required' });
          return;
        }
        const workspacePath = resolvePlannerWorkspace(orgId, projectName);
        if (!workspacePath) {
          res.status(400).json({ error: 'Invalid project name' });
          return;
        }
        if (!(await fs.pathExists(workspacePath))) {
          res.status(404).json({ error: 'Workspace not found' });
          return;
        }
        const { message, level } = req.body || {};
        if (!message || typeof message !== 'string') {
          res.status(400).json({ error: 'message (string) is required' });
          return;
        }
        const log = await plannerService.appendLog(workspacePath, cardId, { message, level });
        emitPlannerUpdated(orgId, projectName);
        res.json({ success: true, log });
      } catch (err: any) {
        res.status(500).json({ error: err?.message || 'Failed to append log' });
      }
    },
  );

  // Flip an acceptance criterion's `done` flag.
  app.patch(
    '/api/planner/:orgId/:projectName/cards/:cardId/criteria/:acId',
    async (req: Request, res: Response): Promise<void> => {
      try {
        const { orgId, projectName, cardId, acId } = req.params;
        if (!orgId || !projectName || !cardId || !acId) {
          res.status(400).json({ error: 'orgId, projectName, cardId and acId are required' });
          return;
        }
        const workspacePath = resolvePlannerWorkspace(orgId, projectName);
        if (!workspacePath) {
          res.status(400).json({ error: 'Invalid project name' });
          return;
        }
        const done = !!req.body?.done;
        const updated = await plannerService.setCriterionDone(workspacePath, cardId, acId, done);
        if (!updated) {
          res.status(404).json({ error: 'Criterion not found' });
          return;
        }
        emitPlannerUpdated(orgId, projectName);
        res.json({ success: true, criterion: updated });
      } catch (err: any) {
        res.status(500).json({ error: err?.message || 'Failed to update criterion' });
      }
    },
  );

  // Force-sync the AppMint AI instructions into a workspace's .vibe/.
  // Idempotent — safe to call repeatedly. Use this to refresh existing
  // workspaces after AI-INSTRUCTIONS.md is updated at the monorepo root.
  app.post('/api/dev-envs/:orgId/:projectName/sync-ai-instructions', async (req: Request, res: Response): Promise<void> => {
    try {
      const { orgId, projectName } = req.params;
      if (!orgId || !projectName) {
        res.status(400).json({ error: 'orgId and projectName are required' });
        return;
      }
      const baseOrgPath = path.resolve(config.session.workspaceBasePath, orgId);
      const workspacePath = path.resolve(baseOrgPath, projectName);
      if (!workspacePath.startsWith(baseOrgPath + path.sep)) {
        res.status(400).json({ error: 'Invalid project name' });
        return;
      }
      if (!(await fs.pathExists(workspacePath))) {
        res.status(404).json({ error: 'Workspace not found' });
        return;
      }
      await fileService.syncAppMintInstructions(workspacePath);
      await fileService.syncPlannerInstructions(workspacePath);
      await fileService.patchClaudeMdForAppMint(workspacePath);
      await fileService.patchClaudeMdForPlanner(workspacePath);
      // Back-fill project.json for workspaces that pre-date it.
      await projectIdentityService.ensure(workspacePath, { orgId, projectName });
      res.json({ success: true });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'sync failed' });
    }
  });

  // Read the permanent project identity for a workspace. Lazy-migrates older
  // workspaces that pre-date project.json by stamping a default record.
  app.get('/api/dev-envs/:orgId/:projectName/identity', async (req: Request, res: Response): Promise<void> => {
    try {
      const { orgId, projectName } = req.params;
      if (!orgId || !projectName) {
        res.status(400).json({ error: 'orgId and projectName are required' });
        return;
      }
      const baseOrgPath = path.resolve(config.session.workspaceBasePath, orgId);
      const workspacePath = path.resolve(baseOrgPath, projectName);
      if (!workspacePath.startsWith(baseOrgPath + path.sep)) {
        res.status(400).json({ error: 'Invalid project name' });
        return;
      }
      if (!(await fs.pathExists(workspacePath))) {
        res.status(404).json({ error: 'Workspace not found' });
        return;
      }
      let identity = await projectIdentityService.read(workspacePath);
      if (!identity) {
        identity = await projectIdentityService.ensure(workspacePath, { orgId, projectName });
      }
      res.json({ success: true, identity });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'identity read failed' });
    }
  });

  app.delete('/api/dev-envs/:orgId/:projectName', async (req: Request, res: Response): Promise<void> => {
    try {
      const { orgId, projectName } = req.params;
      if (!orgId || !projectName) {
        res.status(400).json({ error: 'orgId and projectName are required' });
        return;
      }

      // Path-traversal guard
      const baseOrgPath = path.resolve(config.session.workspaceBasePath, orgId);
      const workspacePath = path.resolve(baseOrgPath, projectName);
      if (!workspacePath.startsWith(baseOrgPath + path.sep)) {
        res.status(400).json({ error: 'Invalid project name' });
        return;
      }

      if (await fs.pathExists(workspacePath)) {
        await fs.remove(workspacePath);
      }
      res.json({ success: true, name: projectName });
    } catch (error) {
      res.status(500).json({ error: 'Failed to delete dev environment' });
    }
  });

  // List dev environments
  app.get('/api/dev-envs/:orgId', async (req: Request, res: Response): Promise<void> => {
    try {
      const { orgId } = req.params;
      if (!orgId) { res.status(400).json({ error: 'orgId is required' }); return; }

      const projects = await fileService.listProjects(config.session.workspaceBasePath, orgId);
      res.json({
        success: true,
        devEnvs: projects.map(p => ({
          name: p.name,
          lastModified: p.lastModified,
          createdAt: p.createdAt,
          status: 'active'
        }))
      });
    } catch (error) {
      res.status(500).json({ success: false, error: 'Failed to list dev environments' });
    }
  });

  // =====================
  // Conversations (chat history) — per orgId/projectName
  // =====================

  // List conversations for a project
  app.get(
    '/api/conversations/:orgId/:projectName',
    async (req: Request, res: Response): Promise<void> => {
      try {
        const { orgId, projectName } = req.params;
        if (!orgId || !projectName) {
          res.status(400).json({ error: 'orgId and projectName are required' });
          return;
        }
        const conversations = await conversationService.listConversations(orgId, projectName);
        res.json({ success: true, conversations });
      } catch (error) {
        res.status(500).json({ success: false, error: 'Failed to list conversations' });
      }
    },
  );

  // Create a new conversation
  app.post(
    '/api/conversations/:orgId/:projectName',
    async (req: Request, res: Response): Promise<void> => {
      try {
        const { orgId, projectName } = req.params;
        if (!orgId || !projectName) {
          res.status(400).json({ error: 'orgId and projectName are required' });
          return;
        }
        const { title, id } = req.body || {};
        const record = await conversationService.createConversation(orgId, projectName, {
          title,
          id,
        });
        res.json({ success: true, conversation: record });
      } catch (error) {
        res.status(500).json({ success: false, error: 'Failed to create conversation' });
      }
    },
  );

  // Get full conversation (metadata + messages)
  app.get(
    '/api/conversations/:orgId/:projectName/:conversationId',
    async (req: Request, res: Response): Promise<void> => {
      try {
        const { orgId, projectName, conversationId } = req.params;
        if (!orgId || !projectName || !conversationId) {
          res.status(400).json({ error: 'orgId, projectName and conversationId are required' });
          return;
        }
        const record = await conversationService.getConversation(
          orgId,
          projectName,
          conversationId,
        );
        if (!record) {
          res.status(404).json({ success: false, error: 'Conversation not found' });
          return;
        }
        res.json({ success: true, conversation: record });
      } catch (error) {
        res.status(500).json({ success: false, error: 'Failed to load conversation' });
      }
    },
  );

  // Patch conversation metadata (rename)
  app.patch(
    '/api/conversations/:orgId/:projectName/:conversationId',
    async (req: Request, res: Response): Promise<void> => {
      try {
        const { orgId, projectName, conversationId } = req.params;
        if (!orgId || !projectName || !conversationId) {
          res.status(400).json({ error: 'orgId, projectName and conversationId are required' });
          return;
        }
        const { title } = req.body || {};
        const record = await conversationService.updateConversation(
          orgId,
          projectName,
          conversationId,
          { title },
        );
        if (!record) {
          res.status(404).json({ success: false, error: 'Conversation not found' });
          return;
        }
        res.json({ success: true, conversation: record });
      } catch (error) {
        res.status(500).json({ success: false, error: 'Failed to update conversation' });
      }
    },
  );

  // Delete a conversation
  app.delete(
    '/api/conversations/:orgId/:projectName/:conversationId',
    async (req: Request, res: Response): Promise<void> => {
      try {
        const { orgId, projectName, conversationId } = req.params;
        if (!orgId || !projectName || !conversationId) {
          res.status(400).json({ error: 'orgId, projectName and conversationId are required' });
          return;
        }
        const ok = await conversationService.deleteConversation(
          orgId,
          projectName,
          conversationId,
        );
        if (!ok) {
          res.status(500).json({ success: false, error: 'Failed to delete conversation' });
          return;
        }
        res.json({ success: true });
      } catch (error) {
        res.status(500).json({ success: false, error: 'Failed to delete conversation' });
      }
    },
  );

  // =====================
  // Download — stream a zip of the workspace
  // =====================
  app.get(
    '/api/dev-envs/:orgId/:projectName/download',
    async (req: Request, res: Response): Promise<void> => {
      try {
        const { orgId, projectName } = req.params;
        if (!orgId || !projectName) {
          res.status(400).json({ error: 'orgId and projectName are required' });
          return;
        }
        const includeGit = req.query['includeGit'] === 'true';

        // Path-traversal guard. Same helper as the preview routes: orgId and
        // projectName are URL-decoded params, so they have to be validated as
        // single segments before being joined onto the workspace root.
        const resolvedWs = resolveWorkspaceFile(orgId, projectName, '.');
        if (!resolvedWs) {
          res.status(400).json({ error: 'Invalid org or project name' });
          return;
        }
        const workspacePath = resolvedWs.workspacePath;
        if (!(await fs.pathExists(workspacePath))) {
          res.status(404).json({ error: 'Project not found' });
          return;
        }

        // Filename format: <orgId>_<projectName>_<YYYYMMDD-HHmmss>.zip
        const now = new Date();
        const pad = (n: number) => String(n).padStart(2, '0');
        const ts =
          `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
          `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
        const filename = `${orgId}_${projectName}_${ts}.zip`;

        res.setHeader('Content-Type', 'application/zip');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

        const archive = archiver('zip', { zlib: { level: 9 } });
        archive.on('error', (err) => {
          // eslint-disable-next-line no-console
          console.error('archiver error:', err);
          if (!res.headersSent) res.status(500).json({ error: 'Zip failed' });
        });
        archive.pipe(res);

        // Add the whole workspace, optionally skipping .git and node_modules
        archive.glob('**/*', {
          cwd: workspacePath,
          dot: true,
          ignore: includeGit
            ? ['node_modules/**']
            : ['.git/**', 'node_modules/**'],
        });

        await archive.finalize();
      } catch (error) {
        // eslint-disable-next-line no-console
        console.error('Download error:', error);
        if (!res.headersSent) {
          res.status(500).json({ error: 'Failed to create download' });
        }
      }
    },
  );

  // =====================
  // Git — basic operations on the project workspace
  // =====================

  // Status: branch + dirty files + remotes (or { isRepo: false })
  app.get(
    '/api/git/:orgId/:projectName/status',
    async (req: Request, res: Response): Promise<void> => {
      try {
        const { orgId, projectName } = req.params;
        if (!orgId || !projectName) {
          res.status(400).json({ error: 'orgId and projectName are required' });
          return;
        }
        const status = await gitService.status(orgId, projectName);
        res.json({ success: true, ...status });
      } catch (error: any) {
        res.status(500).json({ success: false, error: error?.message || 'git status failed' });
      }
    },
  );

  // Clone an existing remote repo into the (empty) workspace
  app.post(
    '/api/git/:orgId/:projectName/clone',
    async (req: Request, res: Response): Promise<void> => {
      try {
        const { orgId, projectName } = req.params;
        const { url, token } = req.body || {};
        if (!orgId || !projectName) {
          res.status(400).json({ error: 'orgId and projectName are required' });
          return;
        }
        if (!url) {
          res.status(400).json({ error: 'repo url is required' });
          return;
        }
        const r = await gitService.clone(orgId, projectName, url, token);
        res.status(r.ok ? 200 : 400).json({ success: r.ok, ...r });
      } catch (error: any) {
        res.status(500).json({ success: false, error: error?.message || 'git clone failed' });
      }
    },
  );

  // Initialize a new git repo
  app.post(
    '/api/git/:orgId/:projectName/init',
    async (req: Request, res: Response): Promise<void> => {
      try {
        const { orgId, projectName } = req.params;
        if (!orgId || !projectName) {
          res.status(400).json({ error: 'orgId and projectName are required' });
          return;
        }
        const r = await gitService.init(orgId, projectName);
        res.status(r.ok ? 200 : 500).json({ success: r.ok, ...r });
      } catch (error: any) {
        res.status(500).json({ success: false, error: error?.message || 'git init failed' });
      }
    },
  );

  // Commit
  app.post(
    '/api/git/:orgId/:projectName/commit',
    async (req: Request, res: Response): Promise<void> => {
      try {
        const { orgId, projectName } = req.params;
        const { message } = req.body || {};
        if (!orgId || !projectName) {
          res.status(400).json({ error: 'orgId and projectName are required' });
          return;
        }
        if (!message?.trim()) {
          res.status(400).json({ error: 'message is required' });
          return;
        }
        const r = await gitService.commit(orgId, projectName, message);
        res.status(r.ok ? 200 : 500).json({ success: r.ok, ...r });
      } catch (error: any) {
        res.status(500).json({ success: false, error: error?.message || 'git commit failed' });
      }
    },
  );

  // Set / replace remote
  app.post(
    '/api/git/:orgId/:projectName/remote',
    async (req: Request, res: Response): Promise<void> => {
      try {
        const { orgId, projectName } = req.params;
        const { name, url } = req.body || {};
        if (!orgId || !projectName) {
          res.status(400).json({ error: 'orgId and projectName are required' });
          return;
        }
        const r = await gitService.setRemote(orgId, projectName, name || 'origin', url);
        res.status(r.ok ? 200 : 500).json({ success: r.ok, ...r });
      } catch (error: any) {
        res.status(500).json({ success: false, error: error?.message || 'git remote failed' });
      }
    },
  );

  // Push (with optional inline token)
  app.post(
    '/api/git/:orgId/:projectName/push',
    async (req: Request, res: Response): Promise<void> => {
      try {
        const { orgId, projectName } = req.params;
        const { remote, branch, token } = req.body || {};
        if (!orgId || !projectName) {
          res.status(400).json({ error: 'orgId and projectName are required' });
          return;
        }
        const r = await gitService.push(orgId, projectName, { remote, branch, token });
        res.status(r.ok ? 200 : 500).json({ success: r.ok, ...r });
      } catch (error: any) {
        res.status(500).json({ success: false, error: error?.message || 'git push failed' });
      }
    },
  );

  // Pull
  app.post(
    '/api/git/:orgId/:projectName/pull',
    async (req: Request, res: Response): Promise<void> => {
      try {
        const { orgId, projectName } = req.params;
        const { remote, branch } = req.body || {};
        if (!orgId || !projectName) {
          res.status(400).json({ error: 'orgId and projectName are required' });
          return;
        }
        const r = await gitService.pull(orgId, projectName, { remote, branch });
        res.status(r.ok ? 200 : 500).json({ success: r.ok, ...r });
      } catch (error: any) {
        res.status(500).json({ success: false, error: error?.message || 'git pull failed' });
      }
    },
  );

  // Recent commit log
  app.get(
    '/api/git/:orgId/:projectName/log',
    async (req: Request, res: Response): Promise<void> => {
      try {
        const { orgId, projectName } = req.params;
        if (!orgId || !projectName) {
          res.status(400).json({ error: 'orgId and projectName are required' });
          return;
        }
        const limit = parseInt((req.query['limit'] as string) || '10', 10);
        const log = await gitService.log(orgId, projectName, limit);
        res.json({ success: true, ...log });
      } catch (error: any) {
        res.status(500).json({ success: false, error: error?.message || 'git log failed' });
      }
    },
  );

  // =====================
  // Cohost — view-only collaboration tokens
  // =====================
  app.post(
    '/api/cohost/:orgId/:projectName',
    async (req: Request, res: Response): Promise<void> => {
      try {
        const { orgId, projectName } = req.params;
        const { hostUserId, hostName } = req.body || {};
        if (!orgId || !projectName) {
          res.status(400).json({ error: 'orgId and projectName are required' });
          return;
        }
        if (!hostUserId) {
          res.status(400).json({ error: 'hostUserId is required' });
          return;
        }
        const session = cohostService.create(orgId, projectName, hostUserId, hostName);
        res.json({ success: true, session });
      } catch (error: any) {
        res.status(500).json({ success: false, error: error?.message || 'cohost create failed' });
      }
    },
  );

  // Resolve a cohost token (used by the joining client to find the project)
  app.get('/api/cohost/:token', async (req: Request, res: Response): Promise<void> => {
    try {
      const { token } = req.params;
      if (!token) {
        res.status(400).json({ error: 'token is required' });
        return;
      }
      const session = cohostService.get(token);
      if (!session) {
        res.status(404).json({ success: false, error: 'Cohost session not found or expired' });
        return;
      }
      cohostService.touch(token);
      res.json({
        success: true,
        session: {
          token: session.token,
          orgId: session.orgId,
          projectName: session.projectName,
          hostName: session.hostName,
          activeGuests: session.activeGuests,
          createdAt: session.createdAt,
        },
      });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || 'cohost lookup failed' });
    }
  });

  // List cohost sessions for a host
  app.get('/api/cohost/host/:userId', async (req: Request, res: Response): Promise<void> => {
    try {
      const { userId } = req.params;
      if (!userId) {
        res.status(400).json({ error: 'userId is required' });
        return;
      }
      const sessions = cohostService.listForHost(userId);
      res.json({ success: true, sessions });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || 'cohost list failed' });
    }
  });

  // Revoke a cohost token
  app.delete('/api/cohost/:token', async (req: Request, res: Response): Promise<void> => {
    try {
      const { token } = req.params;
      if (!token) {
        res.status(400).json({ error: 'token is required' });
        return;
      }
      const ok = cohostService.revoke(token);
      res.json({ success: ok });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || 'cohost revoke failed' });
    }
  });

  // =====================
  // Deploy — provider-aware (default: SpinForge, partner integration)
  // The session-manager holds the `sfpk_` partner key in env. Each request
  // forwards the end user's AppMint JWT (from the Authorization header) so
  // SpinForge can mint a per-customer `sfc_` session via /_partners/auth.
  // The frontend never talks to SpinForge directly.
  // =====================

  const bearerFrom = (req: Request): string => {
    const h = req.headers['authorization'] || '';
    if (typeof h !== 'string') return '';
    return h.startsWith('Bearer ') ? h.slice(7) : h;
  };

  // Start a new deploy job — runs in the background. Returns the jobId
  // immediately so the client can disconnect freely; reconnecting just
  // re-attaches to the same job's event stream.
  app.post(
    '/api/deploy/:provider/:orgId/:projectName',
    async (req: Request, res: Response): Promise<void> => {
      try {
        const { provider, orgId, projectName } = req.params;
        if (!deployProviders[provider]) {
          res.status(400).json({ error: `Unknown provider: ${provider}` });
          return;
        }
        const { customerId, aliases, buildTarget } = req.body || {};
        if (!customerId) {
          res.status(400).json({ error: 'customerId (org email) is required' });
          return;
        }
        const customerToken = bearerFrom(req);
        if (!customerToken) {
          res.status(401).json({ error: 'Missing Authorization: Bearer <appmint JWT>' });
          return;
        }
        // The agent built the project, so it records what it built in
        // `.vibe/project.json`. Reading that beats re-deriving it from
        // package.json on every deploy, which can only ever be a guess and
        // disagrees with the identity file when it's wrong.
        const identity = await projectIdentityService
          .read(resolveWorkspace(orgId, projectName))
          .catch(() => null);
        // `buildTarget` picks what to compile the project *into*. The same
        // Flutter workspace is a static site as a web build and an installable
        // package as an android one, so the target has to ride alongside the
        // framework rather than being derived from it.
        const target = String(buildTarget || 'web').toLowerCase();
        const framework = identity?.framework || undefined;
        const projectType =
          target === 'android' || target === 'ios'
            ? `${framework || 'flutter'}-${target}`
            : framework;

        // AppMint publishes the hostnames and holds the attached domains.
        // Pulling them here keeps the deploy on the names the rest of the
        // platform already knows, and passes through however many domains
        // the customer attached rather than a capped subset.
        const devEnv = await fetchDevEnvRecord(orgId, projectName, customerToken).catch(() => null);

        const job = await deployJobs.start({
          provider,
          orgId,
          projectName,
          projectType,
          customerId,
          customerToken,
          productionUrl: devEnv?.productionUrl,
          config: devEnv?.config,
          aliases: Array.isArray(aliases) && aliases.length
            ? aliases
            : devEnv?.domains,
        });
        res.json({ success: true, jobId: job.id, job });
      } catch (error: any) {
        res.status(500).json({ success: false, error: error?.message || 'deploy failed' });
      }
    },
  );

  // List jobs for a project, most recent first.
  app.get(
    '/api/deploy/jobs/:orgId/:projectName',
    async (req: Request, res: Response): Promise<void> => {
      try {
        const { orgId, projectName } = req.params;
        const jobs = deployJobs.listForProject(orgId, projectName);
        res.json({ success: true, jobs });
      } catch (error: any) {
        res.status(500).json({ success: false, error: error?.message || 'list failed' });
      }
    },
  );

  // Get a single job by id.
  app.get(
    '/api/deploy/job/:jobId',
    async (req: Request, res: Response): Promise<void> => {
      try {
        const { jobId } = req.params;
        const job = deployJobs.get(jobId);
        if (!job) {
          res.status(404).json({ success: false, error: 'job not found' });
          return;
        }
        res.json({ success: true, job });
      } catch (error: any) {
        res.status(500).json({ success: false, error: error?.message || 'get failed' });
      }
    },
  );

  // Stream live step events for a running job. Server-Sent Events:
  // — first yields all existing events (catch-up)
  // — then live events as they happen
  // — closes when the job completes
  app.get(
    '/api/deploy/job/:jobId/stream',
    async (req: Request, res: Response): Promise<void> => {
      try {
        const { jobId } = req.params;
        const job = deployJobs.get(jobId);
        if (!job) {
          res.status(404).json({ success: false, error: 'job not found' });
          return;
        }

        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no'); // disable nginx buffering
        res.flushHeaders?.();

        const send = (event: string, data: any) => {
          res.write(`event: ${event}\n`);
          res.write(`data: ${JSON.stringify(data)}\n\n`);
        };

        // Replay existing events first
        for (const ev of job.events) send('step', ev);

        // If the job is already finished, send done + close
        if (job.status !== 'running') {
          send('done', { status: job.status, result: job.result });
          res.end();
          return;
        }

        // Subscribe to live events
        const unsubscribe = deployJobs.subscribe(jobId, (ev) => {
          send('step', ev);
          if (ev.step === 'done') {
            const latest = deployJobs.get(jobId);
            send('done', { status: latest?.status, result: latest?.result });
            unsubscribe();
            res.end();
          }
        });

        // Heartbeat every 15s so proxies don't drop the connection
        const heartbeat = setInterval(() => {
          res.write(`: keepalive\n\n`);
        }, 15000);

        req.on('close', () => {
          clearInterval(heartbeat);
          unsubscribe();
        });
      } catch (error: any) {
        res.status(500).json({ success: false, error: error?.message || 'stream failed' });
      }
    },
  );

  // Status (readiness) of the live site
  app.get(
    '/api/deploy/:provider/:orgId/:projectName/status',
    async (req: Request, res: Response): Promise<void> => {
      try {
        const { provider, orgId, projectName } = req.params;
        const p = deployProviders[provider];
        if (!p) {
          res.status(400).json({ error: `Unknown provider: ${provider}` });
          return;
        }
        const customerToken = bearerFrom(req);
        if (!customerToken) {
          res.status(401).json({ error: 'Missing Authorization: Bearer <appmint JWT>' });
          return;
        }
        const customerId = (req.query.customerId as string) || '';
        if (!customerId) {
          res.status(400).json({ error: 'customerId query param is required' });
          return;
        }
        const domain = p.domainFor(orgId, projectName);
        const result = await p.status(domain, { orgId, customerId, customerToken, projectName });
        res.json({ ...result, domain, url: `https://${domain}` });
      } catch (error: any) {
        res.status(500).json({ success: false, error: error?.message || 'status failed' });
      }
    },
  );

  // Build history straight from SpinBuild. Durable and server-side, unlike
  // the in-memory deploy-job list, which is lost on restart and only knows
  // about deploys this process happened to run.
  app.get(
    '/api/deploy/:provider/:orgId/:projectName/builds',
    async (req: Request, res: Response): Promise<void> => {
      try {
        const { orgId, projectName } = req.params;
        const customerToken = bearerFrom(req);
        if (!customerToken) {
          res.status(401).json({ error: 'Missing Authorization: Bearer <appmint JWT>' });
          return;
        }
        const customerId = (req.query.customerId as string) || orgId;
        const ctx = { orgId, customerId, customerToken, projectName };
        const sb = await import('../services/spinbuild.service.js');

        // Deploys and previews run through separate pipelines, so listing only
        // the deploy one hid every preview build. Gather both and label them.
        const [deployPipe, previewPipe] = await Promise.all([
          sb.findPipeline(ctx, projectName),
          sb.findPipeline(ctx, `preview-${projectName}`),
        ]);
        const sources = [
          { kind: 'deploy' as const, pipeline: deployPipe },
          { kind: 'preview' as const, pipeline: previewPipe },
        ].filter((x) => x.pipeline);

        const collected = await Promise.all(
          sources.map(async ({ kind, pipeline }) => {
            const list = await sb.listBuilds(ctx, pipeline!.id).catch(() => []);
            return list.map((b) => ({
              id: b.id,
              kind,
              status: b.status,
              error: b.error,
              startedAt: (b as any).startedAt ?? (b as any).createdAt ?? null,
              url: sb.publishedUrl(b),
              artifact: sb.artifactRef(b),
              // Without the stage's own error a failed build reports only
              // "build failed", which says nothing about why.
              stages: (b.stages || []).map((st) => ({
                id: st.id,
                name: st.name,
                status: st.status,
                error: (st as any).error ?? null,
              })),
            }));
          }),
        );

        // Newest first across both pipelines — build ids are ULIDs, so they
        // sort chronologically on their own.
        const builds = collected.flat().sort((a, b) => (a.id < b.id ? 1 : -1));

        // Which one is actually serving. Read from the live site rather than
        // remembered on our side, so it stays true even if a deploy happened
        // somewhere else.
        let liveArtifact: string | undefined;
        try {
          const devEnv = await fetchDevEnvRecord(orgId, projectName, customerToken);
          const liveDomain =
            (devEnv?.productionUrl || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '') ||
            deployProviders['spinforge']!.domainFor(orgId, projectName);
          const { getCustomerSession } = await import('../services/deploy.service.js');
          const session = await getCustomerSession(ctx);
          const sfRes = await fetch(
            `${process.env['SPINFORGE_PARTNER_URL'] || 'https://api.spinforge.dev'}` +
              `/_api/customer/sites/${encodeURIComponent(liveDomain)}`,
            { headers: { Authorization: `Bearer ${session.token}` } },
          );
          if (sfRes.ok) {
            const body: any = await sfRes.json().catch(() => null);
            const site = body?.site || body;
            liveArtifact = site?.containerConfig?.image || site?.artifact || site?.imageRef;
          }
        } catch {
          /* not deployed, or the site can't be read — nothing is marked live */
        }

        res.json({
          success: true,
          pipelineId: deployPipe?.id ?? null,
          previewPipelineId: previewPipe?.id ?? null,
          liveArtifact: liveArtifact ?? null,
          builds: builds.map((b) => ({
            ...b,
            live: !!liveArtifact && b.artifact?.value === liveArtifact,
          })),
        });
      } catch (error: any) {
        res.status(500).json({ success: false, error: error?.message || 'could not list builds' });
      }
    },
  );

  // Promote a build to production.
  //
  // Not a rebuild: this re-runs the deploy stage of a build that already
  // exists, pointing its retained artifact at the production hostname and
  // attaching the customer's domains. The artifact that goes live is byte-for
  // -byte the one that was tested on preview.
  app.post(
    '/api/deploy/:provider/:orgId/:projectName/builds/:buildId/promote',
    async (req: Request, res: Response): Promise<void> => {
      try {
        const { orgId, projectName, buildId } = req.params;
        const customerToken = bearerFrom(req);
        if (!customerToken) {
          res.status(401).json({ error: 'Missing Authorization: Bearer <appmint JWT>' });
          return;
        }
        const customerId = (req.query.customerId as string) || (req.body?.customerId as string) || orgId;
        const ctx = { orgId, customerId, customerToken, projectName };
        const sb = await import('../services/spinbuild.service.js');
        const { setSiteAliases, deployProviders } = await import('../services/deploy.service.js');

        const devEnv = await fetchDevEnvRecord(orgId, projectName, customerToken).catch(() => null);
        const domain =
          (devEnv?.productionUrl || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '') ||
          deployProviders['spinforge']!.domainFor(orgId, projectName);

        // Re-deploy the retained artifact, overriding the stage's baked-in
        // preview host with the live one. Without the override this would
        // redeploy to preview and report success.
        // Only `domain` is overridden. `aliases` is deliberately NOT passed:
        // `deploy.container` is additionalProperties:false and rejects it, so
        // including it made promoting any service project fail pipeline
        // validation. Domains are attached to the *site* below, which covers
        // static and container alike.
        const build = await sb.redeployBuild(ctx, buildId, { domain });

        // Custom domains belong to production, so they're attached here rather
        // than on every preview build.
        let aliases: string[] | undefined;
        if (devEnv?.domains?.length) {
          const synced = await setSiteAliases(ctx, domain, devEnv.domains);
          aliases = synced.aliases;
        }

        res.json({
          success: true,
          buildId: build.id,
          status: build.status,
          domain,
          url: `https://${domain}`,
          aliases,
        });
      } catch (error: any) {
        res.status(500).json({ success: false, error: error?.message || 'promote failed' });
      }
    },
  );

  // The real build output for a stage — npm/vite/compiler lines.
  //
  // Separate from /events on purpose: events are scheduling chatter and say
  // only "terminated failed: unknown" when a build dies. This is what tells
  // anyone why.
  app.get(
    '/api/deploy/:provider/:orgId/:projectName/builds/:buildId/log',
    async (req: Request, res: Response): Promise<void> => {
      try {
        const { orgId, projectName, buildId } = req.params;
        const customerToken = bearerFrom(req);
        if (!customerToken) {
          res.status(401).json({ error: 'Missing Authorization: Bearer <appmint JWT>' });
          return;
        }
        const customerId = (req.query.customerId as string) || orgId;
        const ctx = { orgId, customerId, customerToken, projectName };
        const sb = await import('../services/spinbuild.service.js');

        let stageId = req.query.stageId as string | undefined;
        const build = await sb.getBuild(ctx, buildId!);
        if (!stageId) {
          // Default to whichever stage actually failed — that is the one
          // anyone asking for a log wants to read.
          const bad = (build.stages || []).find(
            (st) => st.status && !['succeeded', 'skipped'].includes(st.status),
          );
          stageId = bad?.id || build.stages?.[0]?.id || 'build';
        }
        const limit = Math.min(parseInt((req.query['limit'] as string) || '120', 10) || 120, 500);
        const log = await sb.fetchStageLog(ctx, buildId!, stageId, limit);
        res.json({ buildId, stageId, status: build.status, log });
      } catch (error: any) {
        res.status(500).json({ error: error?.message || 'log fetch failed' });
      }
    },
  );

  // A single build's events — the log for any build, not just the latest.
  app.get(
    '/api/deploy/:provider/:orgId/:projectName/builds/:buildId/events',
    async (req: Request, res: Response): Promise<void> => {
      try {
        const { orgId, projectName, buildId } = req.params;
        const customerToken = bearerFrom(req);
        if (!customerToken) {
          res.status(401).json({ error: 'Missing Authorization: Bearer <appmint JWT>' });
          return;
        }
        const customerId = (req.query.customerId as string) || orgId;
        const ctx = { orgId, customerId, customerToken, projectName };
        const sb = await import('../services/spinbuild.service.js');
        const events = await sb.getBuildEvents(ctx, buildId, 200);
        res.json({
          success: true,
          events: events.map((e) => ({ ts: e.ts, type: e.type, text: sb.describeEvent(e) })),
        });
      } catch (error: any) {
        res.status(500).json({ success: false, error: error?.message || 'could not read events' });
      }
    },
  );

  // Download a build's artifact — the built output, not the source. Lets a
  // build be handed to another host without rebuilding it.
  app.get(
    '/api/deploy/:provider/:orgId/:projectName/builds/:buildId/artifact',
    async (req: Request, res: Response): Promise<void> => {
      try {
        const { orgId, projectName, buildId } = req.params;
        const customerToken = bearerFrom(req);
        if (!customerToken) {
          res.status(401).json({ error: 'Missing Authorization: Bearer <appmint JWT>' });
          return;
        }
        const customerId = (req.query.customerId as string) || orgId;
        const ctx = { orgId, customerId, customerToken, projectName };
        const sb = await import('../services/spinbuild.service.js');
        const build = await sb.getBuild(ctx, buildId);
        const ref = sb.artifactRef(build);
        if (!ref) {
          res.status(404).json({ error: 'This build produced no downloadable artifact' });
          return;
        }
        const buf = await sb.fetchArtifact(ctx, buildId, ref.stageId, ref.key);
        // An app package is not a zip. Serving an .apk as `application/zip`
        // named `.zip` means the download can't be installed on a device —
        // so take the real extension from the artifact path when it has one
        // and fall back to what the output key implies.
        const BY_KEY: Record<string, string> = {
          apkPath: 'apk',
          aab: 'aab',
          ipaPath: 'ipa',
          artifactZip: 'zip',
          artifactPath: 'zip',
        };
        const fromValue = (ref.value || '').split('?')[0]!.split('/').pop()?.split('.').slice(1).pop();
        const ext = (fromValue && /^[a-z0-9]{2,5}$/i.test(fromValue) ? fromValue : BY_KEY[ref.key]) || 'zip';
        const TYPES: Record<string, string> = {
          apk: 'application/vnd.android.package-archive',
          aab: 'application/octet-stream',
          ipa: 'application/octet-stream',
          zip: 'application/zip',
        };
        res.setHeader('Content-Type', TYPES[ext] || 'application/octet-stream');
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="${projectName}-${buildId}.${ext}"`,
        );
        res.send(buf);
      } catch (error: any) {
        res.status(500).json({ success: false, error: error?.message || 'artifact download failed' });
      }
    },
  );

  // Exchange the caller's AppMint JWT for the SpinForge customer token.
  //
  // session-manager already does this on every deploy; exposing it means you
  // can drive the SpinForge customer API directly with curl instead of
  // digging the partner key and JWT out by hand. Same auth as every other
  // route here, and the token it returns is scoped to that customer.
  app.get(
    '/api/deploy/:provider/:orgId/:projectName/token',
    async (req: Request, res: Response): Promise<void> => {
      try {
        const { orgId, projectName } = req.params;
        const customerToken = bearerFrom(req);
        if (!customerToken) {
          res.status(401).json({ error: 'Missing Authorization: Bearer <appmint JWT>' });
          return;
        }
        const customerId = (req.query.customerId as string) || orgId;
        const { getCustomerSession } = await import('../services/deploy.service.js');
        const session = await getCustomerSession({ orgId, customerId, customerToken, projectName });
        res.json({
          token: session.token,
          customerId: session.customerId,
          expiresAt: session.expiresAt,
          build: 'https://build.spinforge.dev',
          hosting: 'https://api.spinforge.dev',
        });
      } catch (error: any) {
        res.status(500).json({ error: error?.message || 'token exchange failed' });
      }
    },
  );

  // The full site record as SpinForge holds it — type, aliases, SSL, appId.
  // The /status route only answers "is it up"; a details view needs the rest,
  // and the customer surface is the only place it exists.
  app.get(
    '/api/deploy/:provider/:orgId/:projectName/site',
    async (req: Request, res: Response): Promise<void> => {
      try {
        const { provider, orgId, projectName } = req.params;
        const p = deployProviders[provider];
        if (!p) {
          res.status(400).json({ error: `Unknown provider: ${provider}` });
          return;
        }
        const customerToken = bearerFrom(req);
        if (!customerToken) {
          res.status(401).json({ error: 'Missing Authorization: Bearer <appmint JWT>' });
          return;
        }
        const customerId = (req.query.customerId as string) || orgId;
        const domain = p.domainFor(orgId, projectName);
        const { getCustomerSession } = await import('../services/deploy.service.js');
        const session = await getCustomerSession({ orgId, customerId, customerToken, projectName });
        const sfRes = await fetch(
          `${process.env['SPINFORGE_PARTNER_URL'] || 'https://api.spinforge.dev'}` +
            `/_api/customer/sites/${encodeURIComponent(domain)}`,
          { headers: { Authorization: `Bearer ${session.token}` } },
        );
        if (sfRes.status === 404) {
          // Not deployed yet is a normal state, not an error.
          res.json({ exists: false, domain, url: `https://${domain}` });
          return;
        }
        if (!sfRes.ok) {
          res.status(sfRes.status).json({ exists: false, domain, error: `SpinForge returned ${sfRes.status}` });
          return;
        }
        const site = await sfRes.json().catch(() => null);
        res.json({ exists: true, domain, url: `https://${domain}`, site });
      } catch (error: any) {
        res.status(500).json({ exists: false, error: error?.message || 'site lookup failed' });
      }
    },
  );

  // Sync the dev env's custom domain list to SpinForge without rebuilding
  // or re-uploading. Re-runs /_partners/auth with the desired alias list.
  app.post(
    '/api/deploy/:provider/:orgId/:projectName/sync-aliases',
    async (req: Request, res: Response): Promise<void> => {
      try {
        const { provider, orgId, projectName } = req.params;
        if (provider !== 'spinforge') {
          res.status(400).json({ error: 'Sync-aliases is only supported on the SpinForge provider' });
          return;
        }
        const customerToken = bearerFrom(req);
        if (!customerToken) {
          res.status(401).json({ error: 'Missing Authorization: Bearer <appmint JWT>' });
          return;
        }
        const { customerId, aliases } = req.body || {};
        if (!customerId) {
          res.status(400).json({ error: 'customerId is required' });
          return;
        }
        const aliasList = Array.isArray(aliases) ? aliases : [];
        const ctx = { orgId, customerId, customerToken, projectName };

        // Set the aliases directly on the site. This is a routing change, so
        // it neither builds nor redeploys — the previous route re-ran partner
        // auth, which authenticates but never binds the alias to the site.
        // Send the site its full desired alias set; SpinForge diffs it.
        const devEnv = await fetchDevEnvRecord(orgId, projectName, customerToken).catch(() => null);
        const domain =
          (devEnv?.productionUrl || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '') ||
          deployProviders[provider]!.domainFor(orgId, projectName);

        const { setSiteAliases } = await import('../services/deploy.service.js');
        const result = await setSiteAliases(ctx, domain, aliasList);
        res.status(result.success ? 200 : 502).json({ ...result, domain });
      } catch (error: any) {
        res.status(500).json({ success: false, error: error?.message || 'sync failed' });
      }
    },
  );

  // Delete the deployed site
  app.delete(
    '/api/deploy/:provider/:orgId/:projectName',
    async (req: Request, res: Response): Promise<void> => {
      try {
        const { provider, orgId, projectName } = req.params;
        const p = deployProviders[provider];
        if (!p) {
          res.status(400).json({ error: `Unknown provider: ${provider}` });
          return;
        }
        const customerToken = bearerFrom(req);
        if (!customerToken) {
          res.status(401).json({ error: 'Missing Authorization: Bearer <appmint JWT>' });
          return;
        }
        const customerId = (req.query.customerId as string) || '';
        if (!customerId) {
          res.status(400).json({ error: 'customerId query param is required' });
          return;
        }
        const devEnv = await fetchDevEnvRecord(orgId, projectName, customerToken).catch(() => null);
        const live =
          (devEnv?.productionUrl || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '') ||
          p.domainFor(orgId, projectName);
        const ctx = { orgId, customerId, customerToken, projectName };

        // Teardown, per SpinForge's documented lifecycle.
        //
        // `DELETE /apps/by-domain/{domain}` removes hosting, pipelines,
        // builds, artifacts, images and the app's aliases in one call — no app
        // id needed, which is what made the previous approach miss projects
        // that had only ever built to preview.
        //
        // A project is two deployments, preview and live, so both hostnames
        // get their own call. Then the hostname SpinForge auto-provisioned
        // during partner auth: we never asked for it, but it is ours, and
        // leaving it is what turned every deleted project into an orphan.
        const preview = `preview-${live}`;
        const sb = await import('../services/spinbuild.service.js');
        const { getCustomerSession } = await import('../services/deploy.service.js');

        const removed: string[] = [];
        const errors: Array<{ what: string; error: string }> = [];
        const note = (what: string, r: { ok?: boolean; success?: boolean; error?: string }) => {
          if (r.ok === false || r.success === false) {
            // Already gone is the desired end state, not a failure — otherwise
            // re-running a partial delete always reports an error.
            if (!/not.?found|404/i.test(r.error || '')) errors.push({ what, error: r.error || 'failed' });
          } else {
            removed.push(what);
          }
        };

        for (const domain of [preview, live]) {
          note(`app:${domain}`, await sb.deleteAppByDomain(ctx, domain));
        }

        const session = await getCustomerSession(ctx).catch(() => null);
        if (session?.provisionedDomain) {
          note(
            `provisioned:${session.provisionedDomain}`,
            await p.remove(session.provisionedDomain, ctx).catch((err: any) => ({
              success: false,
              error: err?.message || 'delete failed',
            })),
          );
        }

        res.status(errors.length ? 500 : 200).json({
          success: !errors.length,
          removed,
          errors,
        });
      } catch (error: any) {
        res.status(500).json({ success: false, error: error?.message || 'delete failed' });
      }
    },
  );

  // =====================
  // Templates: list and apply starter templates
  // =====================
  // Serve the selector script — returns the full JS in dev, empty in production
  const selectorScriptPath = path.join(process.cwd(), 'dist', 'templates', 'vs-selector.js');
  app.get('/api/vs-selector.js', async (_req: Request, res: Response) => {
    try {
      // Allow cross-origin loading from dev server iframes
      res.set('Access-Control-Allow-Origin', '*');
      res.set('Cross-Origin-Resource-Policy', 'cross-origin');

      if (process.env['NODE_ENV'] === 'production' && !process.env['ENABLE_SELECTOR']) {
        res.type('application/javascript').send('// selector disabled in production');
        return;
      }
      const script = await fs.readFile(selectorScriptPath, 'utf-8');
      res.type('application/javascript').send(script);
    } catch {
      res.type('application/javascript').send('// selector not found');
    }
  });

  // Templates dir
  const templatesDir = path.join(process.cwd(), 'dist', 'templates');

  app.get('/api/templates', async (_req: Request, res: Response) => {
    try {
      await fs.ensureDir(templatesDir);
      const files = await fs.readdir(templatesDir);
      const templates = files
        .filter((f: string) => f.endsWith('.html'))
        .map((f: string) => f.replace('.html', ''));
      res.json({ success: true, templates });
    } catch (error) {
      res.status(500).json({ success: false, error: String(error), dir: templatesDir });
    }
  });

  app.post('/api/templates/apply', async (req: Request, res: Response) => {
    try {
      const { templateId, orgId, projectName } = req.body;
      if (!templateId || !orgId || !projectName) {
        res.status(400).json({ error: 'templateId, orgId, and projectName are required' });
        return;
      }
      const templateFile = path.join(templatesDir, `${templateId}.html`);

      if (!await fs.pathExists(templateFile)) {
        res.status(404).json({ error: 'Template not found' });
        return;
      }

      const workspacePath = path.join(config.session.workspaceBasePath, orgId, projectName);
      await fs.ensureDir(workspacePath);

      // Copy template as index.html
      const content = await fs.readFile(templateFile, 'utf-8');
      await fs.writeFile(path.join(workspacePath, 'index.html'), content, 'utf-8');

      // Add empty main.js and CLAUDE.md
      await fs.writeFile(path.join(workspacePath, 'main.js'), '// Your app code here\nconsole.log("App loaded");\n', 'utf-8');
      if (!await fs.pathExists(path.join(workspacePath, 'CLAUDE.md'))) {
        await fs.writeFile(path.join(workspacePath, 'CLAUDE.md'),
          '# Project Rules\n\n- Every HTML element must have a unique, descriptive `id` attribute.\n- When modifying existing elements, preserve their `id` attributes.\n- When creating new elements, always add a meaningful `id`.\n',
          'utf-8'
        );
      }

      res.json({ success: true, message: 'Template applied' });
    } catch (error) {
      res.status(500).json({ success: false, error: 'Failed to apply template' });
    }
  });

  // =====================
  // Preview: serve workspace files for HTML projects
  // =====================

  // The studio runs on its own origin and embeds these files, so the app-wide
  // helmet defaults work against us here: Cross-Origin-Resource-Policy
  // same-origin makes the browser refuse every image, font, video and
  // stylesheet the preview asks for, and X-Frame-Options SAMEORIGIN blocks
  // framing the document at all. Relax both for this subtree only — everything
  // else keeps the strict defaults.
  //
  // This does not widen who can read a workspace: /preview is already
  // unauthenticated, so anyone with the org and project name can fetch these
  // files directly today. It only permits a browser to render them in a frame.
  app.use('/preview', (_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.removeHeader('X-Frame-Options');
    next();
  });
  // Resolve a tenant's workspace, refusing anything that could reach outside it.
  //
  // orgId and projectName are URL path params, and Express URL-DECODES them —
  // so "..%2F..%2F.." arrives as "../../..". Building the workspace path from
  // them unchecked let a request climb out of the workspace root, and the old
  // traversal check couldn't catch it: it compared the resolved file against
  // the workspace path, which was itself already escaped. That is a
  // cross-tenant read, not just a naming clash.
  //
  // Both must therefore be a SINGLE safe path segment, and the final path is
  // re-checked against the workspace root as well as the tenant directory.
  const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;

  function resolveWorkspaceFile(
    orgId: string,
    projectName: string,
    filePath: string,
  ): { fullPath: string; workspacePath: string } | null {
    if (!SAFE_SEGMENT.test(orgId) || orgId === '.' || orgId === '..') return null;
    if (!SAFE_SEGMENT.test(projectName) || projectName === '.' || projectName === '..') return null;

    const root = path.resolve(config.session.workspaceBasePath);
    const workspacePath = path.resolve(root, orgId, projectName);

    // Belt and braces: the tenant dir must still sit under the root.
    if (workspacePath !== root && !workspacePath.startsWith(root + path.sep)) return null;

    const fullPath = path.resolve(workspacePath, filePath);
    if (fullPath !== workspacePath && !fullPath.startsWith(workspacePath + path.sep)) return null;

    return { fullPath, workspacePath };
  }

  app.get('/preview/:orgId/:projectName/*', async (req: Request, res: Response) => {
    try {
      const { orgId, projectName } = req.params;
      const filePath = req.params[0] || 'index.html';

      const resolved = resolveWorkspaceFile(orgId, projectName, filePath);
      if (!resolved) {
        res.status(403).json({ error: 'Access denied' });
        return;
      }
      const { fullPath } = resolved;

      // Check if file exists
      if (!await fs.pathExists(fullPath)) {
        // If no specific file requested, try index.html
        const indexPath = path.join(fullPath, 'index.html');
        if (await fs.pathExists(indexPath)) {
          res.sendFile(indexPath);
          return;
        }
        res.status(404).json({ error: 'File not found' });
        return;
      }

      // ?download=1 turns the same URL into a save-to-disk link, so the file
      // explorer can reuse it for "Download" without a second endpoint.
      if (req.query['download']) {
        res.setHeader(
          'Content-Disposition',
          `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(fullPath))}`,
        );
      }
      res.sendFile(fullPath);
    } catch (error) {
      res.status(500).json({ error: 'Failed to serve file' });
    }
  });

  // =====================
  // Zip a SELECTION of paths (multi-select download in the file explorer)
  // =====================
  //
  // POST rather than GET: a selection can be hundreds of paths, which does not
  // fit comfortably in a URL. The browser fetches this and saves the blob.
  app.post(
    '/api/workspace/:orgId/:projectName/zip',
    async (req: Request, res: Response): Promise<void> => {
      try {
        const { orgId, projectName } = req.params;
        const paths: unknown = (req.body || {}).paths;

        if (!Array.isArray(paths) || paths.length === 0) {
          res.status(400).json({ error: 'paths must be a non-empty array' });
          return;
        }
        if (paths.length > 2000) {
          res.status(400).json({ error: 'Too many paths (max 2000)' });
          return;
        }

        // Every path is resolved through the same validated helper the preview
        // route uses, so a selection can't be used to reach another tenant.
        const entries: Array<{ fullPath: string; name: string; isDir: boolean }> = [];
        for (const rel of paths) {
          if (typeof rel !== 'string' || !rel) {
            res.status(400).json({ error: 'paths must be strings' });
            return;
          }
          const resolved = resolveWorkspaceFile(orgId, projectName, rel);
          if (!resolved) {
            res.status(403).json({ error: 'Access denied' });
            return;
          }
          if (!(await fs.pathExists(resolved.fullPath))) continue;
          const stat = await fs.stat(resolved.fullPath);
          entries.push({
            fullPath: resolved.fullPath,
            name: rel.replace(/^\/+/, ''),
            isDir: stat.isDirectory(),
          });
        }

        if (entries.length === 0) {
          res.status(404).json({ error: 'None of the selected paths exist' });
          return;
        }

        const now = new Date();
        const pad = (n: number) => String(n).padStart(2, '0');
        const ts = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
          + `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
        const filename = `${projectName}-selection-${ts}.zip`;

        res.setHeader('Content-Type', 'application/zip');
        res.setHeader(
          'Content-Disposition',
          `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
        );

        const archive = archiver('zip', { zlib: { level: 9 } });
        archive.on('error', (err: Error) => {
          console.error('zip selection archiver error:', err);
          // Headers are already sent by this point; destroying is the only
          // honest signal, otherwise the client saves a truncated archive.
          res.destroy(err);
        });
        archive.pipe(res);

        for (const e of entries) {
          if (e.isDir) archive.directory(e.fullPath, e.name);
          else archive.file(e.fullPath, { name: e.name });
        }
        await archive.finalize();
      } catch (error) {
        if (!res.headersSent) {
          res.status(500).json({ error: (error as Error).message });
        }
      }
    },
  );

  // Preview: bare route defaults to index.html
  app.get('/preview/:orgId/:projectName', async (req: Request, res: Response) => {
    const { orgId, projectName } = req.params;
    const resolved = resolveWorkspaceFile(orgId, projectName, 'index.html');
    if (!resolved) {
      res.status(403).json({ error: 'Access denied' });
      return;
    }
    const indexPath = resolved.fullPath;
    if (await fs.pathExists(indexPath)) {
      res.sendFile(indexPath);
    } else {
      res.status(404).send(`<!DOCTYPE html>
<html><head><title>No Preview</title></head>
<body style="margin:0;display:flex;align-items:center;justify-content:center;height:100vh;font-family:system-ui,sans-serif;background:#fafafa;color:#888">
<div style="text-align:center">
<p style="font-size:14px;margin:0">No <code>index.html</code> found</p>
<p style="font-size:12px;margin:8px 0 0;opacity:0.6">Add an index.html to your project to preview it here</p>
</div>
</body></html>`);
    }
  });

  // Admin endpoints
  app.get('/api/admin/sessions', async (req: Request, res: Response) => {
    try {
      const sessions = await persistence.getAllSessions();
      res.json({ success: true, sessions });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Failed to get all sessions'
      });
    }
  });

  app.post('/api/admin/broadcast', async (req: Request, res: Response) => {
    try {
      const { userId, event, data } = req.body;

      if (userId) {
        await bridge.broadcastToUser(userId, event, data);
      } else {
        // Broadcast to all users - would need to implement this in bridge
        return res.status(400).json({ error: 'Broadcast to all not yet implemented' });
      }

      res.json({ success: true, message: 'Message broadcasted' });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Failed to broadcast message'
      });
    }
  });

  // Auth endpoints removed — auth is owned entirely by the AppMint server
  // (profile/user/signin, profile/user/magic-link). The session-manager
  // never proxies auth calls.
}
/**
 * The dev-env record as AppMint holds it: the hostnames it publishes and every
 * domain the customer attached. AppMint owns project identity, so this is the
 * authority for both — not anything session-manager derives.
 */
async function fetchDevEnvRecord(
  orgId: string,
  projectName: string,
  customerToken: string,
): Promise<{
  appId?: string;
  productionUrl?: string;
  domains?: string[];
  config?: Record<string, any>;
} | null> {
  const host = process.env['APPMINT_HOST'] || 'https://appengine.appmint.io';
  const res = await fetch(`${host}/dev-env/get-spinforge/${encodeURIComponent(projectName)}`, {
    headers: { Authorization: `Bearer ${customerToken}`, orgid: orgId },
  });
  if (!res.ok) return null;
  const body: any = await res.json().catch(() => null);
  const data = body?.data || body;
  return {
    appId: data?.appId,
    productionUrl: data?.productionUrl,
    domains: Array.isArray(data?.domains) ? data.domains : undefined,
    config: data?.config && typeof data.config === 'object' ? data.config : undefined,
  };
}
