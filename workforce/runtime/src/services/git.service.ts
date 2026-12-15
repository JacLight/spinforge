/**
 * Lightweight git operations for a dev-env workspace.
 *
 * Wraps the local `git` CLI via child_process. We deliberately avoid pulling
 * in `simple-git` to keep dependencies minimal — these few commands are easy
 * to spawn directly.
 */
import { spawn } from 'child_process';
import path from 'path';
import fs from 'fs-extra';
import config from '../config/config.js';
import { Logger } from '../utils/logger.js';

const logger = new Logger('GitService');

interface GitRunResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number | null;
}

/** Resolve a workspace path with a path-traversal guard. */
function workspaceFor(orgId: string, projectName: string): string {
  const base = path.resolve(config.session.workspaceBasePath, orgId);
  const ws = path.resolve(base, projectName);
  if (!ws.startsWith(base + path.sep)) {
    throw new Error('Invalid project path');
  }
  return ws;
}

/** Run `git <args>` inside the workspace, capturing stdout/stderr. */
function runGit(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<GitRunResult> {
  return new Promise((resolve) => {
    const child = spawn('git', args, {
      cwd,
      env: { ...process.env, ...(env || {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (b: Buffer) => (stdout += b.toString()));
    child.stderr?.on('data', (b: Buffer) => (stderr += b.toString()));
    child.on('close', (code) => {
      resolve({ ok: code === 0, stdout, stderr, code });
    });
    child.on('error', (err) => {
      resolve({ ok: false, stdout, stderr: err.message, code: null });
    });
  });
}

export const gitService = {
  /** Whether the workspace already has a `.git` directory. */
  async isRepo(orgId: string, projectName: string): Promise<boolean> {
    const ws = workspaceFor(orgId, projectName);
    return fs.pathExists(path.join(ws, '.git'));
  },

  /** Initialize a new git repo in the workspace if one doesn't exist. */
  async init(orgId: string, projectName: string): Promise<GitRunResult> {
    const ws = workspaceFor(orgId, projectName);
    if (await this.isRepo(orgId, projectName)) {
      return { ok: true, stdout: 'already initialized', stderr: '', code: 0 };
    }
    const r = await runGit(ws, ['init', '-b', 'main']);
    if (r.ok) {
      // Best-effort default identity so commits don't blow up
      await runGit(ws, ['config', 'user.email', 'studio@vibe.local']);
      await runGit(ws, ['config', 'user.name', 'Vibe Studio']);
    }
    return r;
  },

  /** `git status --porcelain=v1` output, plus the current branch. */
  async status(orgId: string, projectName: string): Promise<{
    isRepo: boolean;
    branch?: string;
    files: { path: string; status: string }[];
    remotes: { name: string; url: string }[];
  }> {
    if (!(await this.isRepo(orgId, projectName))) {
      return { isRepo: false, files: [], remotes: [] };
    }
    const ws = workspaceFor(orgId, projectName);
    const [statusR, branchR, remoteR] = await Promise.all([
      runGit(ws, ['status', '--porcelain=v1']),
      runGit(ws, ['rev-parse', '--abbrev-ref', 'HEAD']),
      runGit(ws, ['remote', '-v']),
    ]);
    const files = statusR.stdout
      .split('\n')
      .filter((l) => l.trim())
      .map((line) => ({
        status: line.slice(0, 2).trim(),
        path: line.slice(3),
      }));
    const remotes: { name: string; url: string }[] = [];
    for (const line of remoteR.stdout.split('\n')) {
      const m = line.match(/^(\S+)\s+(\S+)\s+\(fetch\)/);
      if (m) remotes.push({ name: m[1], url: m[2] });
    }
    return {
      isRepo: true,
      branch: branchR.stdout.trim() || undefined,
      files,
      remotes,
    };
  },

  /** `git add . && git commit -m <message>`. */
  async commit(
    orgId: string,
    projectName: string,
    message: string,
  ): Promise<GitRunResult> {
    if (!message.trim()) {
      return { ok: false, stdout: '', stderr: 'commit message required', code: 1 };
    }
    const ws = workspaceFor(orgId, projectName);
    if (!(await this.isRepo(orgId, projectName))) {
      const init = await this.init(orgId, projectName);
      if (!init.ok) return init;
    }
    const add = await runGit(ws, ['add', '-A']);
    if (!add.ok) return add;
    return runGit(ws, ['commit', '-m', message]);
  },

  /**
   * Add (or replace) a remote. The url should look like
   * `https://github.com/owner/repo.git`.
   */
  async setRemote(
    orgId: string,
    projectName: string,
    name: string,
    url: string,
  ): Promise<GitRunResult> {
    if (!name || !url) {
      return { ok: false, stdout: '', stderr: 'remote name and url required', code: 1 };
    }
    const ws = workspaceFor(orgId, projectName);
    if (!(await this.isRepo(orgId, projectName))) {
      const init = await this.init(orgId, projectName);
      if (!init.ok) return init;
    }
    // Replace if it exists, otherwise add
    const existing = await runGit(ws, ['remote', 'get-url', name]);
    if (existing.ok) {
      return runGit(ws, ['remote', 'set-url', name, url]);
    }
    return runGit(ws, ['remote', 'add', name, url]);
  },

  /**
   * Push to a remote using a Personal Access Token. The token is injected
   * into the URL just for this call and never persisted.
   */
  async push(
    orgId: string,
    projectName: string,
    opts: { remote?: string; branch?: string; token?: string },
  ): Promise<GitRunResult> {
    const ws = workspaceFor(orgId, projectName);
    if (!(await this.isRepo(orgId, projectName))) {
      return { ok: false, stdout: '', stderr: 'not a git repo', code: 1 };
    }
    const remote = opts.remote || 'origin';
    const branch = opts.branch || 'main';

    // If a token was provided, fetch the remote URL, inject it for this push,
    // and let `git push <url> <branch>` do the work without changing config.
    if (opts.token) {
      const urlR = await runGit(ws, ['remote', 'get-url', remote]);
      if (!urlR.ok) return urlR;
      const url = urlR.stdout.trim();
      let authedUrl = url;
      try {
        const parsed = new URL(url);
        parsed.username = 'x-access-token';
        parsed.password = opts.token;
        authedUrl = parsed.toString();
      } catch {
        return { ok: false, stdout: '', stderr: `invalid remote url: ${url}`, code: 1 };
      }
      return runGit(ws, ['push', authedUrl, `HEAD:${branch}`]);
    }

    return runGit(ws, ['push', remote, branch]);
  },

  /** Pull / fetch+merge. */
  async pull(
    orgId: string,
    projectName: string,
    opts: { remote?: string; branch?: string } = {},
  ): Promise<GitRunResult> {
    const ws = workspaceFor(orgId, projectName);
    if (!(await this.isRepo(orgId, projectName))) {
      return { ok: false, stdout: '', stderr: 'not a git repo', code: 1 };
    }
    return runGit(ws, ['pull', opts.remote || 'origin', opts.branch || 'main']);
  },

  /**
   * Clone an existing remote repo INTO the workspace. The workspace must be
   * empty (or contain only the CLAUDE.md scaffold) — we won't blow away user
   * work. If a token is supplied it's injected into the URL just for the
   * clone command, never persisted.
   */
  async clone(
    orgId: string,
    projectName: string,
    url: string,
    token?: string,
  ): Promise<GitRunResult> {
    if (!url) {
      return { ok: false, stdout: '', stderr: 'repo url required', code: 1 };
    }
    const ws = workspaceFor(orgId, projectName);
    await fs.ensureDir(ws);

    // Refuse if the workspace already has substantive content. We allow at
    // most CLAUDE.md plus dotfiles so a freshly-created dev env can still be
    // attached to a remote repo via clone.
    const entries = await fs.readdir(ws);
    const meaningful = entries.filter(
      (n) => !n.startsWith('.') && n !== 'CLAUDE.md',
    );
    if (meaningful.length > 0) {
      return {
        ok: false,
        stdout: '',
        stderr: 'workspace is not empty — clone would overwrite files',
        code: 1,
      };
    }

    // Inject the token into the URL if provided
    let cloneUrl = url;
    if (token) {
      try {
        const parsed = new URL(url);
        parsed.username = 'x-access-token';
        parsed.password = token;
        cloneUrl = parsed.toString();
      } catch {
        return { ok: false, stdout: '', stderr: `invalid repo url: ${url}`, code: 1 };
      }
    }

    // Clone into a temp dir then move contents into ws so we don't have to
    // delete the workspace itself (which would orphan the open socket /
    // file watchers).
    const tmpDir = path.join(path.dirname(ws), `.tmp-clone-${Date.now()}`);
    try {
      const r = await runGit(path.dirname(ws), ['clone', cloneUrl, tmpDir]);
      if (!r.ok) {
        await fs.remove(tmpDir).catch(() => {});
        return r;
      }
      // Move every entry from tmpDir into ws
      const cloned = await fs.readdir(tmpDir);
      for (const name of cloned) {
        const src = path.join(tmpDir, name);
        const dest = path.join(ws, name);
        if (await fs.pathExists(dest)) {
          await fs.remove(dest);
        }
        await fs.move(src, dest);
      }
      await fs.remove(tmpDir);
      return { ok: true, stdout: 'cloned', stderr: '', code: 0 };
    } catch (err: any) {
      await fs.remove(tmpDir).catch(() => {});
      return { ok: false, stdout: '', stderr: err?.message || 'clone failed', code: 1 };
    }
  },

  /** Recent commit log (one line each). */
  async log(orgId: string, projectName: string, limit = 10): Promise<{
    isRepo: boolean;
    commits: { hash: string; message: string; date?: string }[];
  }> {
    if (!(await this.isRepo(orgId, projectName))) {
      return { isRepo: false, commits: [] };
    }
    const ws = workspaceFor(orgId, projectName);
    const r = await runGit(ws, [
      'log',
      `-n${limit}`,
      '--pretty=format:%h|%s|%cI',
    ]);
    if (!r.ok) {
      logger.warn(`git log failed: ${r.stderr}`);
      return { isRepo: true, commits: [] };
    }
    const commits = r.stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [hash, message, date] = line.split('|');
        return { hash, message, date };
      });
    return { isRepo: true, commits };
  },
};
