import fs from 'fs-extra';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { Logger } from '../utils/logger.js';
import config from '../config/config.js';

/**
 * Persistent chat history scoped per (orgId, projectName).
 *
 * Architecture:
 *   workspaceBasePath/orgId/projectName/.vibe/conversations/
 *     index.json                       — array of ConversationSummary
 *     <conversationId>.json            — full ConversationRecord with messages
 *
 * Conversations are independent of runtime UserSessions. A single dev env
 * can hold many conversations and each one tracks its own Claude `--resume`
 * session id so resume picks up the right thread.
 */

export interface PersistedMessage {
  /** Stable client id (msg-<ts>-<rnd>). */
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  /** ISO 8601 string. */
  timestamp: string;
  /** Optional: which Claude task this came from. */
  taskId?: string;
  /** Optional: tool calls / file changes / thoughts captured during streaming. */
  fileChanges?: any[];
  thoughts?: string[];
  /** Final state when known: complete | error. */
  status?: string;
}

export interface ConversationRecord {
  id: string;
  orgId: string;
  projectName: string;
  title: string;
  /** ISO 8601. */
  createdAt: string;
  /** ISO 8601. */
  updatedAt: string;
  /** The Claude CLI session id used to `--resume` this conversation. */
  claudeSessionId?: string;
  messages: PersistedMessage[];
}

export interface ConversationSummary {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  /** First user message preview, useful for the switcher list. */
  preview?: string;
}

class ConversationService {
  private logger = new Logger('ConversationService');

  /** Folder that holds conversations for a specific dev env. */
  private dirFor(orgId: string, projectName: string): string {
    return path.join(
      config.session.workspaceBasePath,
      orgId,
      projectName,
      '.vibe',
      'conversations',
    );
  }

  private indexPath(orgId: string, projectName: string): string {
    return path.join(this.dirFor(orgId, projectName), 'index.json');
  }

  private recordPath(orgId: string, projectName: string, conversationId: string): string {
    // Path-traversal guard
    const dir = this.dirFor(orgId, projectName);
    const file = path.resolve(dir, `${conversationId}.json`);
    if (!file.startsWith(path.resolve(dir) + path.sep)) {
      throw new Error('Invalid conversation id');
    }
    return file;
  }

  private async ensureDir(orgId: string, projectName: string): Promise<void> {
    await fs.ensureDir(this.dirFor(orgId, projectName));
  }

  /** Load the conversation index for a project. */
  async listConversations(
    orgId: string,
    projectName: string,
  ): Promise<ConversationSummary[]> {
    try {
      const file = this.indexPath(orgId, projectName);
      if (!(await fs.pathExists(file))) return [];
      const data = await fs.readJson(file);
      if (!Array.isArray(data)) return [];
      // Most-recently-used first
      return [...data].sort((a, b) =>
        new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
      );
    } catch (err) {
      this.logger.error(`Failed to list conversations for ${orgId}/${projectName}:`, err);
      return [];
    }
  }

  private async writeIndex(
    orgId: string,
    projectName: string,
    summaries: ConversationSummary[],
  ): Promise<void> {
    await this.ensureDir(orgId, projectName);
    await fs.writeJson(this.indexPath(orgId, projectName), summaries, { spaces: 2 });
  }

  /** Append-or-replace a single summary in the index. */
  private async updateIndexEntry(
    orgId: string,
    projectName: string,
    summary: ConversationSummary,
  ): Promise<void> {
    const all = await this.listConversations(orgId, projectName);
    const idx = all.findIndex((c) => c.id === summary.id);
    if (idx >= 0) {
      all[idx] = summary;
    } else {
      all.push(summary);
    }
    await this.writeIndex(orgId, projectName, all);
  }

  private summarize(record: ConversationRecord): ConversationSummary {
    const firstUser = record.messages.find((m) => m.role === 'user');
    return {
      id: record.id,
      title: record.title,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      messageCount: record.messages.length,
      preview: firstUser?.content?.slice(0, 120),
    };
  }

  /** Load the full conversation record (including messages). */
  async getConversation(
    orgId: string,
    projectName: string,
    conversationId: string,
  ): Promise<ConversationRecord | null> {
    try {
      const file = this.recordPath(orgId, projectName, conversationId);
      if (!(await fs.pathExists(file))) return null;
      return (await fs.readJson(file)) as ConversationRecord;
    } catch (err) {
      this.logger.error(
        `Failed to load conversation ${orgId}/${projectName}/${conversationId}:`,
        err,
      );
      return null;
    }
  }

  /** Create a new (empty) conversation and return it. */
  async createConversation(
    orgId: string,
    projectName: string,
    opts: { title?: string; id?: string } = {},
  ): Promise<ConversationRecord> {
    await this.ensureDir(orgId, projectName);
    const now = new Date().toISOString();
    const record: ConversationRecord = {
      id: opts.id || uuidv4(),
      orgId,
      projectName,
      title: opts.title?.trim() || 'New chat',
      createdAt: now,
      updatedAt: now,
      messages: [],
    };
    await fs.writeJson(this.recordPath(orgId, projectName, record.id), record, {
      spaces: 2,
    });
    await this.updateIndexEntry(orgId, projectName, this.summarize(record));
    return record;
  }

  /** Append one message to a conversation, creating it if missing. */
  async appendMessage(
    orgId: string,
    projectName: string,
    conversationId: string,
    message: PersistedMessage,
  ): Promise<ConversationRecord> {
    let record = await this.getConversation(orgId, projectName, conversationId);
    if (!record) {
      record = await this.createConversation(orgId, projectName, { id: conversationId });
    }

    record.messages.push(message);
    record.updatedAt = new Date().toISOString();

    // Auto-title from the first user message if still default
    if (record.title === 'New chat' && message.role === 'user' && message.content) {
      record.title = message.content.split('\n')[0].slice(0, 60).trim() || 'New chat';
    }

    await fs.writeJson(this.recordPath(orgId, projectName, conversationId), record, {
      spaces: 2,
    });
    await this.updateIndexEntry(orgId, projectName, this.summarize(record));
    return record;
  }

  /** Patch metadata on a conversation (title, claudeSessionId, ...). */
  async updateConversation(
    orgId: string,
    projectName: string,
    conversationId: string,
    patch: Partial<Pick<ConversationRecord, 'title' | 'claudeSessionId'>>,
  ): Promise<ConversationRecord | null> {
    const record = await this.getConversation(orgId, projectName, conversationId);
    if (!record) return null;
    if (patch.title !== undefined) record.title = patch.title;
    if (patch.claudeSessionId !== undefined) record.claudeSessionId = patch.claudeSessionId;
    record.updatedAt = new Date().toISOString();
    await fs.writeJson(this.recordPath(orgId, projectName, conversationId), record, {
      spaces: 2,
    });
    await this.updateIndexEntry(orgId, projectName, this.summarize(record));
    return record;
  }

  /** Delete a conversation and remove it from the index. */
  async deleteConversation(
    orgId: string,
    projectName: string,
    conversationId: string,
  ): Promise<boolean> {
    try {
      const file = this.recordPath(orgId, projectName, conversationId);
      if (await fs.pathExists(file)) {
        await fs.remove(file);
      }
      const all = await this.listConversations(orgId, projectName);
      const filtered = all.filter((c) => c.id !== conversationId);
      await this.writeIndex(orgId, projectName, filtered);
      return true;
    } catch (err) {
      this.logger.error(
        `Failed to delete conversation ${orgId}/${projectName}/${conversationId}:`,
        err,
      );
      return false;
    }
  }
}

export const conversationService = new ConversationService();
