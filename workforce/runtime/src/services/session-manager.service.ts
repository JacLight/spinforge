import { EventEmitter } from 'events';
import { v4 as uuidv4 } from 'uuid';
import * as fs from 'fs-extra';
import * as path from 'path';
import { UserSession, SessionStatus, SessionConfig } from '../models/session.model.js';
import { Logger } from '../utils/logger.js';

export class SessionManager extends EventEmitter {
  private sessions: Map<string, UserSession> = new Map();
  private userToSession: Map<string, string> = new Map();
  private projectToSessions: Map<string, Set<string>> = new Map();
  private config: SessionConfig;
  private logger: Logger;
  private cleanupInterval?: NodeJS.Timeout;

  constructor(config: SessionConfig) {
    super();
    this.config = config;
    this.logger = new Logger('SessionManager');
    this.startCleanupTimer();
  }

  private getProjectKey(orgId: string, projectName: string): string {
    return `${orgId}/${projectName}`;
  }

  async createSession(userId: string, orgId: string, projectName: string, metadata?: Record<string, any>): Promise<UserSession> {
    this.logger.info(`Creating session for user: ${userId}, org: ${orgId}, project: ${projectName}`);

    const projectKey = this.getProjectKey(orgId, projectName);

    // Check if user already has a session for this project
    const existingSessionId = this.userToSession.get(userId);
    if (existingSessionId) {
      const existingSession = this.sessions.get(existingSessionId);
      if (existingSession &&
          existingSession.status === SessionStatus.ACTIVE &&
          existingSession.orgId === orgId &&
          existingSession.projectName === projectName) {
        this.logger.info(`User ${userId} already has an active session for project ${projectKey}`);
        existingSession.lastActivity = new Date();
        return existingSession;
      }
      // User switching projects - terminate old session first
      if (existingSession) {
        this.logger.info(`User ${userId} switching projects, terminating old session`);
        await this.terminateSession(existingSessionId);
      }
    }

    const sessionId = uuidv4();
    const workspace = path.join(this.config.workspaceBasePath, orgId, projectName);

    // Create workspace directory (persists across sessions)
    await fs.ensureDir(workspace);

    const session: UserSession = {
      userId,
      sessionId,
      orgId,
      projectName,
      workspace,
      createdAt: new Date(),
      lastActivity: new Date(),
      status: SessionStatus.ACTIVE,
      metadata
    };

    // Store session
    this.sessions.set(sessionId, session);
    this.userToSession.set(userId, sessionId);

    // Track sessions per project
    if (!this.projectToSessions.has(projectKey)) {
      this.projectToSessions.set(projectKey, new Set());
    }
    this.projectToSessions.get(projectKey)!.add(sessionId);

    this.emit('sessionCreated', session);
    return session;
  }

  async getSession(userId: string): Promise<UserSession | null> {
    const sessionId = this.userToSession.get(userId);
    if (!sessionId) return null;

    const session = this.sessions.get(sessionId);
    if (!session) return null;

    session.lastActivity = new Date();
    return session;
  }

  async terminateSession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;

    this.logger.info(`Terminating session ${sessionId}`);
    session.status = SessionStatus.TERMINATING;

    // Kill any active claude process
    if (session.activeProcess && !session.activeProcess.killed) {
      session.activeProcess.kill('SIGTERM');
      setTimeout(() => {
        if (session.activeProcess && !session.activeProcess.killed) {
          session.activeProcess.kill('SIGKILL');
        }
      }, 5000);
    }

    // NOTE: DO NOT delete workspace - projects persist across sessions

    // Remove from project tracking
    const projectKey = this.getProjectKey(session.orgId, session.projectName);
    const projectSessions = this.projectToSessions.get(projectKey);
    if (projectSessions) {
      projectSessions.delete(sessionId);
      if (projectSessions.size === 0) {
        this.projectToSessions.delete(projectKey);
      }
    }

    // Remove from maps
    this.sessions.delete(sessionId);
    this.userToSession.delete(session.userId);

    session.status = SessionStatus.TERMINATED;
    this.emit('sessionTerminated', session);
  }

  private startCleanupTimer(): void {
    this.cleanupInterval = setInterval(() => {
      this.cleanupIdleSessions();
    }, 60000);
  }

  private async cleanupIdleSessions(): Promise<void> {
    const now = Date.now();

    for (const [sessionId, session] of this.sessions) {
      const idleTime = now - session.lastActivity.getTime();

      if (idleTime > this.config.maxIdleTime) {
        this.logger.info(`Session ${sessionId} idle for ${idleTime}ms, terminating`);
        await this.terminateSession(sessionId);
      }

      const sessionDuration = now - session.createdAt.getTime();
      if (sessionDuration > this.config.maxSessionDuration) {
        this.logger.info(`Session ${sessionId} exceeded max duration, terminating`);
        await this.terminateSession(sessionId);
      }
    }
  }

  async updateActivity(userId: string): Promise<void> {
    const session = await this.getSession(userId);
    if (session) {
      session.lastActivity = new Date();
    }
  }

  getMetrics(): {
    totalSessions: number;
    activeSessions: number;
    idleSessions: number;
  } {
    let activeSessions = 0;
    let idleSessions = 0;

    for (const session of this.sessions.values()) {
      if (session.status === SessionStatus.ACTIVE) {
        activeSessions++;
      } else if (session.status === SessionStatus.IDLE) {
        idleSessions++;
      }
    }

    return {
      totalSessions: this.sessions.size,
      activeSessions,
      idleSessions
    };
  }

  async shutdown(): Promise<void> {
    this.logger.info('Shutting down SessionManager');

    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
    }

    const terminationPromises = Array.from(this.sessions.keys()).map(sessionId =>
      this.terminateSession(sessionId)
    );

    await Promise.all(terminationPromises);
    this.logger.info('All sessions terminated');
  }
}
