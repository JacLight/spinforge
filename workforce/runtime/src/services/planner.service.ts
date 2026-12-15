/**
 * Project Planner service.
 *
 * The planner is a per-project blueprint: cards represent screens, sections,
 * features, and backend integrations; edges represent flows between them.
 * Storage is JSON (React Flow's native format) with an auto-generated
 * markdown mirror so the AI can read the plan in the same format Cursor /
 * Windsurf / Replit Agent use.
 *
 *   .vibe/planner.json  — source of truth (nodes, edges, positions)
 *   .vibe/planner.md    — generated view, regenerated on every save
 *
 * The AI reads both. The AI updates by writing to planner.json (directly
 * via file tools or via the session-manager PUT endpoint); the service
 * regenerates planner.md after every write.
 */
import path from 'path';
import fs from 'fs-extra';
import { Logger } from '../utils/logger.js';

const logger = new Logger('PlannerService');

export type PlannerCardType = 'screen' | 'section' | 'feature' | 'backend' | 'note';
export type PlannerCardStatus = 'planned' | 'in-progress' | 'done' | 'blocked';

export interface PlannerFile {
  id: string;
  url: string;
  path?: string;
  caption?: string;
}

export interface AcceptanceCriterion {
  id: string;
  text: string;
  done: boolean;
}

export interface PlannerCardLog {
  id: string;
  timestamp: string;
  level?: 'info' | 'success' | 'error' | 'warning';
  message: string;
}

export interface PlannerCard {
  id: string;
  title: string;
  /** Markdown. Primary information surface — links, specs, notes, research, requirements. */
  description: string;
  /** Acceptance criteria — what must be true for this card to be done. AI ticks them off as work completes. Not applicable to `note` cards. */
  acceptanceCriteria: AcceptanceCriterion[];
  type: PlannerCardType;
  status: PlannerCardStatus;
  /** Free-form tags — commonly AppMint integration names (auth, 2fa, collections, etc.). */
  tags: string[];
  /** Attached files from the built-in file manager (any type). */
  files: PlannerFile[];
  /** Append-only AI progress feed for this card. */
  logs: PlannerCardLog[];
  position: { x: number; y: number };
  collapsed?: boolean;
  completedAt?: string;
}

export interface PlannerEdge {
  id: string;
  source: string;
  target: string;
  /** `top-source` | `right-source` | `bottom-source` | `left-source` */
  sourceHandle?: string;
  /** `top-target` | `right-target` | `bottom-target` | `left-target` */
  targetHandle?: string;
  label?: string;
}

export interface PlannerDoc {
  version: 1;
  cards: PlannerCard[];
  edges: PlannerEdge[];
  updatedAt: string;
}

const EMPTY_DOC = (): PlannerDoc => ({
  version: 1,
  cards: [],
  edges: [],
  updatedAt: new Date().toISOString(),
});

const STATUS_EMOJI: Record<PlannerCardStatus, string> = {
  planned: '○',
  'in-progress': '◐',
  done: '●',
  blocked: '✕',
};

const TYPE_LABEL: Record<PlannerCardType, string> = {
  screen: 'Screen',
  section: 'Section',
  feature: 'Feature',
  backend: 'Backend',
  note: 'Note',
};

class PlannerService {
  private vibeDirFor(workspacePath: string): string {
    return path.join(workspacePath, '.vibe');
  }
  private jsonPath(workspacePath: string): string {
    return path.join(this.vibeDirFor(workspacePath), 'planner.json');
  }
  private mdPath(workspacePath: string): string {
    return path.join(this.vibeDirFor(workspacePath), 'planner.md');
  }

  /**
   * Read the planner doc. Returns an empty doc when the file doesn't exist
   * so the UI has something to render.
   */
  async read(workspacePath: string): Promise<PlannerDoc> {
    const p = this.jsonPath(workspacePath);
    try {
      const raw = await fs.readFile(p, 'utf-8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.cards)) {
        return EMPTY_DOC();
      }
      return {
        version: 1,
        cards: parsed.cards,
        edges: Array.isArray(parsed.edges) ? parsed.edges : [],
        updatedAt: parsed.updatedAt || new Date().toISOString(),
      };
    } catch {
      return EMPTY_DOC();
    }
  }

  /**
   * Partial-update a single card — merges the patch into the existing card
   * and writes the whole doc back. Useful for the AI so it doesn't have
   * to read-modify-write the entire doc to change one field.
   */
  async patchCard(
    workspacePath: string,
    cardId: string,
    patch: Partial<PlannerCard>,
  ): Promise<PlannerDoc> {
    const doc = await this.read(workspacePath);
    const next: PlannerDoc = {
      ...doc,
      cards: doc.cards.map((c) => (c.id === cardId ? { ...c, ...patch } : c)),
    };
    return this.write(workspacePath, next);
  }

  /**
   * Append a log entry to a card atomically. Never rewrites existing logs.
   */
  async appendLog(
    workspacePath: string,
    cardId: string,
    entry: {
      message: string;
      level?: PlannerCardLog['level'];
    },
  ): Promise<PlannerCardLog> {
    const doc = await this.read(workspacePath);
    const log: PlannerCardLog = {
      id: Math.random().toString(36).slice(2, 10),
      timestamp: new Date().toISOString(),
      level: entry.level,
      message: String(entry.message || ''),
    };
    const next: PlannerDoc = {
      ...doc,
      cards: doc.cards.map((c) =>
        c.id === cardId ? { ...c, logs: [...(c.logs || []), log] } : c,
      ),
    };
    await this.write(workspacePath, next);
    return log;
  }

  /**
   * Toggle (or set) a single acceptance criterion's `done` flag. Returns
   * the updated criterion so the caller can confirm.
   */
  async setCriterionDone(
    workspacePath: string,
    cardId: string,
    criterionId: string,
    done: boolean,
  ): Promise<AcceptanceCriterion | null> {
    const doc = await this.read(workspacePath);
    let updated: AcceptanceCriterion | null = null;
    const next: PlannerDoc = {
      ...doc,
      cards: doc.cards.map((c) => {
        if (c.id !== cardId) return c;
        return {
          ...c,
          acceptanceCriteria: c.acceptanceCriteria.map((a) => {
            if (a.id !== criterionId) return a;
            updated = { ...a, done };
            return updated;
          }),
        };
      }),
    };
    if (!updated) return null;
    await this.write(workspacePath, next);
    return updated;
  }

  /**
   * Write the planner doc (whole-doc replace) and regenerate planner.md.
   * The timestamp is always bumped server-side — callers' updatedAt is ignored.
   */
  async write(workspacePath: string, doc: PlannerDoc): Promise<PlannerDoc> {
    const clean: PlannerDoc = {
      version: 1,
      cards: (doc.cards || []).map((c) => this.sanitizeCard(c)),
      edges: (doc.edges || []).map((e) => this.sanitizeEdge(e)),
      updatedAt: new Date().toISOString(),
    };
    await fs.ensureDir(this.vibeDirFor(workspacePath));
    await fs.writeFile(this.jsonPath(workspacePath), JSON.stringify(clean, null, 2), 'utf-8');
    try {
      await fs.writeFile(this.mdPath(workspacePath), this.toMarkdown(clean), 'utf-8');
    } catch (err: any) {
      logger.warn(`planner.md generation failed: ${err?.message}`);
    }
    return clean;
  }

  private sanitizeCard(c: Partial<PlannerCard>): PlannerCard {
    const type: PlannerCardType =
      c.type === 'screen' ||
      c.type === 'section' ||
      c.type === 'feature' ||
      c.type === 'backend' ||
      c.type === 'note'
        ? c.type
        : 'feature';
    const status: PlannerCardStatus =
      c.status === 'planned' ||
      c.status === 'in-progress' ||
      c.status === 'done' ||
      c.status === 'blocked'
        ? c.status
        : 'planned';
    // Migrate old `expectations: string` field to `acceptanceCriteria`.
    // If the card has old-style expectations text, turn it into a single
    // criterion (or split on lines if it looks like a list).
    let acceptanceCriteria: AcceptanceCriterion[];
    if (Array.isArray((c as any).acceptanceCriteria)) {
      acceptanceCriteria = (c as any).acceptanceCriteria.map((a: any) =>
        this.sanitizeCriterion(a),
      );
    } else if (typeof (c as any).expectations === 'string' && (c as any).expectations.trim()) {
      const lines = (c as any).expectations
        .split('\n')
        .map((l: string) => l.replace(/^[-*•]\s*/, '').trim())
        .filter((l: string) => l.length > 0);
      acceptanceCriteria = (lines.length > 0 ? lines : [(c as any).expectations.trim()]).map(
        (text: string) => ({
          id: Math.random().toString(36).slice(2, 10),
          text,
          done: false,
        }),
      );
    } else {
      acceptanceCriteria = [];
    }

    return {
      id: String(c.id || Math.random().toString(36).slice(2, 10)),
      title: String(c.title || 'Untitled'),
      description: String(c.description || ''),
      acceptanceCriteria,
      type,
      status,
      tags: Array.isArray(c.tags) ? c.tags.map((t) => String(t)) : [],
      files: Array.isArray((c as any).files)
        ? (c as any).files.map((f: any) => this.sanitizeFile(f))
        : Array.isArray((c as any).images)
          ? // Legacy: older docs used `images`. Migrate on read.
            (c as any).images.map((i: any) => this.sanitizeFile(i))
          : [],
      logs: Array.isArray((c as any).logs)
        ? (c as any).logs.map((l: any) => this.sanitizeLog(l))
        : [],
      position: {
        x: Number(c.position?.x || 0),
        y: Number(c.position?.y || 0),
      },
      collapsed: typeof c.collapsed === 'boolean' ? c.collapsed : undefined,
      completedAt: c.completedAt ? String(c.completedAt) : undefined,
    };
  }

  private sanitizeFile(f: Partial<PlannerFile>): PlannerFile {
    return {
      id: String(f.id || Math.random().toString(36).slice(2, 10)),
      url: String(f.url || ''),
      path: f.path ? String(f.path) : undefined,
      caption: f.caption ? String(f.caption) : undefined,
    };
  }

  private sanitizeCriterion(a: Partial<AcceptanceCriterion>): AcceptanceCriterion {
    return {
      id: String(a.id || Math.random().toString(36).slice(2, 10)),
      text: String(a.text || ''),
      done: !!a.done,
    };
  }

  private sanitizeLog(l: Partial<PlannerCardLog>): PlannerCardLog {
    const level =
      l.level === 'info' || l.level === 'success' || l.level === 'error' || l.level === 'warning'
        ? l.level
        : undefined;
    return {
      id: String(l.id || Math.random().toString(36).slice(2, 10)),
      timestamp: String(l.timestamp || new Date().toISOString()),
      level,
      message: String(l.message || ''),
    };
  }

  private sanitizeEdge(e: Partial<PlannerEdge>): PlannerEdge {
    return {
      id: String(e.id || Math.random().toString(36).slice(2, 10)),
      source: String(e.source || ''),
      target: String(e.target || ''),
      sourceHandle: e.sourceHandle ? String(e.sourceHandle) : undefined,
      targetHandle: e.targetHandle ? String(e.targetHandle) : undefined,
      label: e.label ? String(e.label) : undefined,
    };
  }

  /**
   * Generate the markdown mirror. Deliberately uses the same shape as
   * Cursor / Windsurf / Replit plan.md so Claude's existing mental model
   * transfers over. Read-only from the user's side — regenerated on every
   * write to planner.json.
   */
  private toMarkdown(doc: PlannerDoc): string {
    const lines: string[] = [];
    lines.push('# Project Plan');
    lines.push('');
    lines.push('> Auto-generated from `.vibe/planner.json`. This file is a read-only mirror —');
    lines.push('> edits to it will be overwritten. Update the plan by editing `planner.json` or');
    lines.push('> using the Planner panel in Vibe Studio.');
    lines.push('');
    lines.push(`_Last updated: ${doc.updatedAt}_`);
    lines.push('');

    if (doc.cards.length === 0) {
      lines.push('_No cards yet. Add one from the Planner panel or instruct Claude to create one._');
      return lines.join('\n') + '\n';
    }

    // Group by status so "what's done / in flight / next" reads linearly
    const statusOrder: PlannerCardStatus[] = ['in-progress', 'planned', 'blocked', 'done'];
    const byStatus: Record<PlannerCardStatus, PlannerCard[]> = {
      planned: [],
      'in-progress': [],
      done: [],
      blocked: [],
    };
    for (const c of doc.cards) byStatus[c.status].push(c);

    for (const status of statusOrder) {
      const group = byStatus[status];
      if (group.length === 0) continue;
      lines.push(`## ${STATUS_EMOJI[status]} ${this.titleCase(status)} (${group.length})`);
      lines.push('');
      for (const card of group) {
        const typeLabel = TYPE_LABEL[card.type];
        lines.push(`### ${card.title}`);
        lines.push('');
        const meta: string[] = [`**Type:** ${typeLabel}`, `**Status:** ${card.status}`];
        if (card.tags.length) meta.push(`**Tags:** ${card.tags.join(', ')}`);
        if (card.completedAt) meta.push(`**Completed:** ${card.completedAt}`);
        lines.push(meta.join(' · '));
        lines.push('');

        // Description
        if (card.description.trim()) {
          lines.push(card.description.trim());
          lines.push('');
        }

        // Acceptance Criteria (hidden for note-type cards)
        if (card.type !== 'note' && card.acceptanceCriteria && card.acceptanceCriteria.length) {
          lines.push('**Acceptance Criteria:**');
          for (const ac of card.acceptanceCriteria) {
            lines.push(`- [${ac.done ? 'x' : ' '}] ${ac.text}`);
          }
          lines.push('');
        }

        // Files — render images inline with markdown image syntax, others as links
        if (card.files && card.files.length) {
          lines.push('**Files:**');
          const imageExtRe = /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i;
          for (const f of card.files) {
            const label = f.caption || (f.path ? f.path.split('/').pop() : '') || 'file';
            const src = f.url || f.path || '';
            if (src && imageExtRe.test(f.path || f.url || '')) {
              lines.push(`![${label}](${src})`);
            } else if (src) {
              lines.push(`- [${label}](${src})`);
            } else {
              lines.push(`- ${label}`);
            }
          }
          lines.push('');
        }

        // Connections
        const incoming = doc.edges.filter((e) => e.target === card.id);
        const outgoing = doc.edges.filter((e) => e.source === card.id);
        if (incoming.length) {
          const names = incoming
            .map((e) => doc.cards.find((c) => c.id === e.source)?.title || e.source)
            .join(', ');
          lines.push(`← depends on: ${names}`);
        }
        if (outgoing.length) {
          const names = outgoing
            .map((e) => doc.cards.find((c) => c.id === e.target)?.title || e.target)
            .join(', ');
          lines.push(`→ connects to: ${names}`);
        }
        if (incoming.length || outgoing.length) lines.push('');

        // AI activity log
        if (card.logs && card.logs.length) {
          lines.push('**Activity log:**');
          for (const log of card.logs.slice(-20)) {
            const ts = log.timestamp.replace('T', ' ').split('.')[0];
            const prefix = log.level ? `[${log.level}] ` : '';
            lines.push(`- ${ts} — ${prefix}${log.message}`);
          }
          lines.push('');
        }
      }
    }

    return lines.join('\n') + '\n';
  }

  private titleCase(s: string): string {
    return s
      .split(/[\s-]+/)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(' ');
  }
}

export const plannerService = new PlannerService();
