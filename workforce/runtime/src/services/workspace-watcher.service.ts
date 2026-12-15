import chokidar, { FSWatcher } from 'chokidar';
import path from 'path';
import { Logger } from '../utils/logger.js';

/**
 * Filesystem watcher for live workspaces.
 *
 * Until this existed, every `file:*` event the server sent was a direct reply
 * to the socket that had just asked for something. Anything that changed the
 * workspace by another route — Claude writing files during an AI turn, a build
 * emitting `dist/`, an upload, a second tab, a git pull on the box — left the
 * file tree in the browser stale until the user hit refresh.
 *
 * One watcher per `orgId/projectName`, reference-counted across the sockets
 * looking at that project, so ten tabs on one project cost one inotify tree.
 *
 * Changes are coalesced: editors and build tools write in bursts (write temp,
 * rename, chmod), and a tree rebuild per event would be both wasteful and
 * visibly janky. We wait for quiet, then push the whole tree once — the client
 * already replaces its tree wholesale on `file:tree`, so no diffing protocol
 * is needed on either side.
 */

const SETTLE_MS = 400;

/** Never watched: huge, noisy, and none of it belongs in the file tree. */
const IGNORED = [
  /(^|[/\\])\../,            // dotfiles and dot-dirs (.git, .vibe, .next, .cache)
  /(^|[/\\])node_modules([/\\]|$)/,
  /(^|[/\\])(dist|build|out|coverage|target|vendor)([/\\]|$)/,
  /(^|[/\\])__pycache__([/\\]|$)/,
  /\.(log|lock|swp|swx|tmp|pyc)$/,
  /(^|[/\\])\.DS_Store$/,
];

interface Entry {
  watcher: FSWatcher;
  /** How many sockets currently care about this project. */
  refs: number;
  timer: NodeJS.Timeout | null;
}

export type ChangeHandler = (key: string, workspace: string) => void;

class WorkspaceWatcherService {
  private logger = new Logger('WorkspaceWatcher');
  private entries = new Map<string, Entry>();
  private onChange: ChangeHandler | null = null;

  /** Called once at startup with the callback that broadcasts the new tree. */
  setChangeHandler(handler: ChangeHandler): void {
    this.onChange = handler;
  }

  private key(orgId: string, projectName: string): string {
    return `${orgId}/${projectName}`;
  }

  /**
   * Start watching (or take a reference on an existing watcher for) a project.
   * Safe to call on every socket connection and every session switch.
   */
  watch(orgId: string, projectName: string, workspace: string): void {
    const key = this.key(orgId, projectName);
    const existing = this.entries.get(key);
    if (existing) {
      existing.refs += 1;
      return;
    }

    const watcher = chokidar.watch(workspace, {
      ignored: IGNORED,
      ignoreInitial: true,
      // The workspace lives on local disk; native events are reliable and far
      // cheaper than polling. `depth` keeps a runaway nested tree from eating
      // the inotify watch limit.
      usePolling: false,
      depth: 12,
      // Don't fire until a file has stopped growing — a 40MB upload would
      // otherwise emit a tree rebuild for every chunk.
      awaitWriteFinish: { stabilityThreshold: 250, pollInterval: 100 },
    });

    const entry: Entry = { watcher, refs: 1, timer: null };
    this.entries.set(key, entry);

    const schedule = (event: string, filePath: string) => {
      this.logger.debug(`${key}: ${event} ${path.relative(workspace, filePath)}`);
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = setTimeout(() => {
        entry.timer = null;
        this.onChange?.(key, workspace);
      }, SETTLE_MS);
    };

    watcher
      .on('add', (p) => schedule('add', p))
      .on('unlink', (p) => schedule('unlink', p))
      .on('addDir', (p) => schedule('addDir', p))
      .on('unlinkDir', (p) => schedule('unlinkDir', p))
      // `change` matters too: a file rewritten in place changes its size and
      // mtime, and the tree shows both.
      .on('change', (p) => schedule('change', p))
      .on('error', (err) => this.logger.warn(`Watcher error for ${key}: ${(err as Error).message}`));

    this.logger.info(`Watching ${key} at ${workspace}`);
  }

  /** Drop one reference; the watcher closes when the last viewer leaves. */
  unwatch(orgId: string, projectName: string): void {
    const key = this.key(orgId, projectName);
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.refs -= 1;
    if (entry.refs > 0) return;
    if (entry.timer) clearTimeout(entry.timer);
    entry.watcher.close().catch(() => {});
    this.entries.delete(key);
    this.logger.info(`Stopped watching ${key}`);
  }

  async closeAll(): Promise<void> {
    for (const [key, entry] of this.entries) {
      if (entry.timer) clearTimeout(entry.timer);
      await entry.watcher.close().catch(() => {});
      this.logger.info(`Stopped watching ${key}`);
    }
    this.entries.clear();
  }
}

export const workspaceWatcher = new WorkspaceWatcherService();
export default workspaceWatcher;
