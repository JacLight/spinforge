import { createClient, RedisClientType } from 'redis';
import fs from 'fs-extra';
import * as path from 'path';
import { UserSession, SessionStatus } from '../models/session.model.js';
import { Logger } from '../utils/logger.js';

export interface SessionState {
  userId: string;
  sessionId: string;
  workspace: string;
  context: any;
  history: any[];
  metadata?: Record<string, any>;
  createdAt: string;
  lastActivity: string;
}

export interface PersistenceConfig {
  redisUrl?: string;
  fallbackToFile?: boolean;
  persistencePath?: string;
  ttl?: number; // Time to live in seconds
}

export class SessionPersistence {
  private redis?: RedisClientType;
  private logger: Logger;
  private config: PersistenceConfig;
  private isRedisAvailable: boolean = false;

  constructor(config: PersistenceConfig = {}) {
    this.logger = new Logger('SessionPersistence');
    this.config = {
      fallbackToFile: true,
      persistencePath: './data/sessions',
      ttl: 86400, // 24 hours default
      ...config
    };

    if (this.config.fallbackToFile && this.config.persistencePath) {
      fs.ensureDirSync(this.config.persistencePath);
    }

    this.initializeRedis();
  }

  private async initializeRedis(): Promise<void> {
    if (!this.config.redisUrl) {
      this.logger.info('Redis URL not provided, using file-based persistence');
      return;
    }

    try {
      this.redis = createClient({
        url: this.config.redisUrl,
        socket: {
          reconnectStrategy: (retries) => {
            if (retries > 10) {
              this.logger.error('Max Redis reconnection attempts reached');
              return new Error('Max reconnection attempts reached');
            }
            return Math.min(retries * 100, 3000);
          }
        }
      });

      this.redis.on('error', (err) => {
        this.logger.error('Redis client error:', err);
        this.isRedisAvailable = false;
      });

      this.redis.on('connect', () => {
        this.logger.info('Connected to Redis');
        this.isRedisAvailable = true;
      });

      await this.redis.connect();
      
      // Test connection
      await this.redis.ping();
      this.isRedisAvailable = true;
      this.logger.info('Redis connection established');
    } catch (error) {
      this.logger.error('Failed to connect to Redis:', error);
      this.isRedisAvailable = false;
      
      if (!this.config.fallbackToFile) {
        throw new Error('Redis connection failed and file fallback is disabled');
      }
    }
  }

  async saveSession(session: UserSession, context?: any, history?: any[]): Promise<void> {
    const sessionState: SessionState = {
      userId: session.userId,
      sessionId: session.sessionId,
      workspace: session.workspace,
      context: context || {},
      history: history || [],
      metadata: session.metadata,
      createdAt: session.createdAt.toISOString(),
      lastActivity: session.lastActivity.toISOString()
    };

    const key = `session:${session.userId}`;
    const data = JSON.stringify(sessionState);

    try {
      if (this.isRedisAvailable && this.redis) {
        await this.redis.setEx(key, this.config.ttl!, data);
        this.logger.debug(`Session saved to Redis: ${key}`);
      } else if (this.config.fallbackToFile) {
        await this.saveToFile(key, sessionState);
      }
    } catch (error) {
      this.logger.error(`Failed to save session ${session.sessionId}:`, error);
      
      // Try fallback if Redis fails
      if (this.config.fallbackToFile && !this.isRedisAvailable) {
        await this.saveToFile(key, sessionState);
      } else {
        throw error;
      }
    }
  }

  async loadSession(userId: string): Promise<SessionState | null> {
    const key = `session:${userId}`;

    try {
      if (this.isRedisAvailable && this.redis) {
        const data = await this.redis.get(key);
        if (data) {
          this.logger.debug(`Session loaded from Redis: ${key}`);
          return JSON.parse(data);
        }
      }
      
      // Try file fallback
      if (this.config.fallbackToFile) {
        return await this.loadFromFile(key);
      }
      
      return null;
    } catch (error) {
      this.logger.error(`Failed to load session for user ${userId}:`, error);
      
      // Try fallback
      if (this.config.fallbackToFile) {
        return await this.loadFromFile(key);
      }
      
      return null;
    }
  }

  async deleteSession(userId: string): Promise<void> {
    const key = `session:${userId}`;

    try {
      if (this.isRedisAvailable && this.redis) {
        await this.redis.del(key);
        this.logger.debug(`Session deleted from Redis: ${key}`);
      }
      
      if (this.config.fallbackToFile) {
        await this.deleteFile(key);
      }
    } catch (error) {
      this.logger.error(`Failed to delete session for user ${userId}:`, error);
    }
  }

  async getAllSessions(): Promise<SessionState[]> {
    const sessions: SessionState[] = [];

    try {
      if (this.isRedisAvailable && this.redis) {
        const keys = await this.redis.keys('session:*');
        
        for (const key of keys) {
          const data = await this.redis.get(key);
          if (data) {
            sessions.push(JSON.parse(data));
          }
        }
      } else if (this.config.fallbackToFile && this.config.persistencePath) {
        const files = await fs.readdir(this.config.persistencePath);
        
        for (const file of files) {
          if (file.startsWith('session_') && file.endsWith('.json')) {
            const filePath = path.join(this.config.persistencePath, file);
            const data = await fs.readJson(filePath);
            sessions.push(data);
          }
        }
      }
    } catch (error) {
      this.logger.error('Failed to get all sessions:', error);
    }

    return sessions;
  }

  async saveWorkspace(sessionId: string, files: Record<string, string>): Promise<void> {
    const key = `workspace:${sessionId}`;
    
    try {
      if (this.isRedisAvailable && this.redis) {
        await this.redis.setEx(key, this.config.ttl!, JSON.stringify(files));
      } else if (this.config.fallbackToFile && this.config.persistencePath) {
        const filePath = path.join(
          this.config.persistencePath,
          `workspace_${sessionId.replace(/[^a-zA-Z0-9]/g, '_')}.json`
        );
        await fs.writeJson(filePath, files);
      }
    } catch (error) {
      this.logger.error(`Failed to save workspace for session ${sessionId}:`, error);
    }
  }

  async loadWorkspace(sessionId: string): Promise<Record<string, string> | null> {
    const key = `workspace:${sessionId}`;
    
    try {
      if (this.isRedisAvailable && this.redis) {
        const data = await this.redis.get(key);
        return data ? JSON.parse(data) : null;
      } else if (this.config.fallbackToFile && this.config.persistencePath) {
        const filePath = path.join(
          this.config.persistencePath,
          `workspace_${sessionId.replace(/[^a-zA-Z0-9]/g, '_')}.json`
        );
        
        if (await fs.pathExists(filePath)) {
          return await fs.readJson(filePath);
        }
      }
    } catch (error) {
      this.logger.error(`Failed to load workspace for session ${sessionId}:`, error);
    }
    
    return null;
  }

  private async saveToFile(key: string, data: SessionState): Promise<void> {
    if (!this.config.persistencePath) return;
    
    const fileName = `${key.replace(/[^a-zA-Z0-9]/g, '_')}.json`;
    const filePath = path.join(this.config.persistencePath, fileName);
    
    await fs.writeJson(filePath, data, { spaces: 2 });
    this.logger.debug(`Session saved to file: ${filePath}`);
  }

  private async loadFromFile(key: string): Promise<SessionState | null> {
    if (!this.config.persistencePath) return null;
    
    const fileName = `${key.replace(/[^a-zA-Z0-9]/g, '_')}.json`;
    const filePath = path.join(this.config.persistencePath, fileName);
    
    if (await fs.pathExists(filePath)) {
      const data = await fs.readJson(filePath);
      this.logger.debug(`Session loaded from file: ${filePath}`);
      return data;
    }
    
    return null;
  }

  private async deleteFile(key: string): Promise<void> {
    if (!this.config.persistencePath) return;
    
    const fileName = `${key.replace(/[^a-zA-Z0-9]/g, '_')}.json`;
    const filePath = path.join(this.config.persistencePath, fileName);
    
    if (await fs.pathExists(filePath)) {
      await fs.remove(filePath);
      this.logger.debug(`Session file deleted: ${filePath}`);
    }
  }

  async cleanup(): Promise<void> {
    if (this.redis) {
      await this.redis.quit();
      this.logger.info('Redis connection closed');
    }
  }
}