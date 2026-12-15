/**
 * Cohost (live collaboration) service.
 *
 * Lets a project owner generate a shareable token. Anyone visiting the URL
 * with that token gets a read-only mirror of the project preview + file
 * tree. Tokens are stored in-memory keyed by token id; they expire after
 * 24 hours of inactivity.
 *
 * This is intentionally minimal — full bidirectional CRDT editing is out of
 * scope for this MVP. Round one is "share-my-screen" view-only.
 */
import { v4 as uuidv4 } from 'uuid';
import { Logger } from '../utils/logger.js';

const logger = new Logger('CohostService');

interface CohostSession {
  token: string;
  orgId: string;
  projectName: string;
  hostUserId: string;
  /** Display name of the inviter shown to the joining party. */
  hostName?: string;
  createdAt: number;
  lastActivity: number;
  /** Number of guests currently connected via this token. */
  activeGuests: number;
}

const TTL_MS = 24 * 60 * 60 * 1000;

class CohostService {
  private sessions = new Map<string, CohostSession>();

  constructor() {
    // Periodic cleanup
    setInterval(() => this.gc(), 60 * 60 * 1000); // hourly
  }

  /** Create a new cohost token for a project. */
  create(orgId: string, projectName: string, hostUserId: string, hostName?: string): CohostSession {
    const token = uuidv4();
    const session: CohostSession = {
      token,
      orgId,
      projectName,
      hostUserId,
      hostName,
      createdAt: Date.now(),
      lastActivity: Date.now(),
      activeGuests: 0,
    };
    this.sessions.set(token, session);
    logger.info(`Created cohost session ${token} for ${orgId}/${projectName} by ${hostUserId}`);
    return session;
  }

  /** Look up a session by token. Returns null if missing/expired. */
  get(token: string): CohostSession | null {
    const s = this.sessions.get(token);
    if (!s) return null;
    if (Date.now() - s.lastActivity > TTL_MS) {
      this.sessions.delete(token);
      return null;
    }
    return s;
  }

  /** Mark the session as recently active. Call when a guest connects. */
  touch(token: string): void {
    const s = this.sessions.get(token);
    if (s) s.lastActivity = Date.now();
  }

  /** Increment / decrement active guest count. */
  guestJoined(token: string): number {
    const s = this.sessions.get(token);
    if (!s) return 0;
    s.activeGuests += 1;
    s.lastActivity = Date.now();
    return s.activeGuests;
  }

  guestLeft(token: string): number {
    const s = this.sessions.get(token);
    if (!s) return 0;
    s.activeGuests = Math.max(0, s.activeGuests - 1);
    s.lastActivity = Date.now();
    return s.activeGuests;
  }

  /** Revoke a session immediately. */
  revoke(token: string): boolean {
    return this.sessions.delete(token);
  }

  /** List sessions hosted by a specific user. */
  listForHost(hostUserId: string): CohostSession[] {
    return Array.from(this.sessions.values()).filter((s) => s.hostUserId === hostUserId);
  }

  /** Drop expired sessions. */
  private gc(): void {
    const now = Date.now();
    let removed = 0;
    for (const [token, s] of this.sessions) {
      if (now - s.lastActivity > TTL_MS) {
        this.sessions.delete(token);
        removed++;
      }
    }
    if (removed) logger.info(`Cohost gc removed ${removed} expired session(s)`);
  }
}

export const cohostService = new CohostService();
export type { CohostSession };
