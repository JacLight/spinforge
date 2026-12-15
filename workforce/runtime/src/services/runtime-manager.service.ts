import { ChildProcess, spawn } from 'child_process';
import { EventEmitter } from 'events';
import fs from 'fs-extra';
import * as path from 'path';
import { PortAllocator } from '../utils/port-allocator.js';
import { Logger } from '../utils/logger.js';

export type ProjectType = 'html' | 'react' | 'nextjs' | 'vue' | 'flutter' | 'node' | 'unknown';

export interface RuntimeInfo {
  projectType: ProjectType;
  port: number | null;
  process: ChildProcess | null;
  url: string | null;
  status: 'stopped' | 'starting' | 'running' | 'error';
  error?: string;
}

interface RuntimeEntry {
  key: string; // orgId/projectName
  info: RuntimeInfo;
  /**
   * Recent dev-server output, newest last.
   *
   * Output used to be emitted to the browser and dropped. That left the agent
   * unable to see why the server it just started crashed — the one place the
   * real error appears. Capped so a chatty server cannot grow without bound;
   * the tail is what matters when something fails.
   */
  logs: Array<{ ts: number; type: 'stdout' | 'stderr'; data: string }>;
}

/** Kept small deliberately: this is a crash tail, not a log store. */
const MAX_LOG_LINES = 300;

export class RuntimeManager extends EventEmitter {
  private runtimes: Map<string, RuntimeEntry> = new Map();
  private portAllocator: PortAllocator;
  private logger: Logger;

  constructor(basePort: number = 41000, portRange: number = 1000) {
    super();
    this.portAllocator = new PortAllocator(basePort, basePort + portRange);
    this.logger = new Logger('RuntimeManager');
  }

  /**
   * Detect project type from workspace files
   */
  async detectProjectType(workspacePath: string): Promise<ProjectType> {
    try {
      // Flutter: pubspec.yaml
      if (await fs.pathExists(path.join(workspacePath, 'pubspec.yaml'))) {
        return 'flutter';
      }

      // Check for package.json-based projects
      const pkgPath = path.join(workspacePath, 'package.json');
      if (await fs.pathExists(pkgPath)) {
        const pkg = JSON.parse(await fs.readFile(pkgPath, 'utf-8'));
        const deps = { ...pkg.dependencies, ...pkg.devDependencies };

        // Next.js
        if (deps['next']) return 'nextjs';
        // Vue
        if (deps['vue']) return 'vue';
        // React (create-react-app, vite+react, etc.)
        if (deps['react']) return 'react';
        // Generic node project with a start script
        if (pkg.scripts?.start || pkg.scripts?.dev) return 'node';
      }

      // Plain HTML: has index.html
      if (await fs.pathExists(path.join(workspacePath, 'index.html'))) {
        return 'html';
      }

      return 'unknown';
    } catch {
      return 'unknown';
    }
  }

  /**
   * Get the startup command for a project type
   */
  private getStartCommand(projectType: ProjectType, port: number): { cmd: string; args: string[] } | null {
    switch (projectType) {
      case 'react':
        return { cmd: 'npx', args: ['vite', '--port', port.toString(), '--host', '0.0.0.0'] };
      case 'nextjs':
        return { cmd: 'npx', args: ['next', 'dev', '--port', port.toString()] };
      case 'vue':
        return { cmd: 'npx', args: ['vite', '--port', port.toString(), '--host', '0.0.0.0'] };
      case 'flutter':
        return { cmd: 'flutter', args: ['run', '-d', 'web-server', '--web-port', port.toString(), '--web-hostname', '0.0.0.0'] };
      case 'node':
        return { cmd: 'npm', args: ['start'] };
      case 'html':
        // HTML projects don't need a dev server — served via buildPreview
        return null;
      default:
        return null;
    }
  }

  /**
   * Start a runtime for a project. Returns runtime info.
   */
  async startRuntime(workspacePath: string, orgId: string, projectName: string): Promise<RuntimeInfo> {
    const key = `${orgId}/${projectName}`;

    // Already running?
    const existing = this.runtimes.get(key);
    if (existing && existing.info.status === 'running') {
      return existing.info;
    }

    const projectType = await this.detectProjectType(workspacePath);
    this.logger.info(`Detected project type: ${projectType} for ${key}`);

    // HTML projects don't need a runtime
    if (projectType === 'html' || projectType === 'unknown') {
      const info: RuntimeInfo = {
        projectType,
        port: null,
        process: null,
        url: null,
        status: 'stopped',
      };
      return info;
    }

    // Install deps if needed
    if (['react', 'nextjs', 'vue', 'node'].includes(projectType)) {
      const nodeModules = path.join(workspacePath, 'node_modules');
      if (!await fs.pathExists(nodeModules)) {
        this.logger.info(`Installing dependencies for ${key}...`);
        this.emit('runtimeStatus', { key, status: 'installing' });
        await this.runCommand('npm', ['install'], workspacePath);
      }
    }

    // Allocate port
    const port = await this.portAllocator.allocate();
    const startCmd = this.getStartCommand(projectType, port);

    if (!startCmd) {
      return { projectType, port: null, process: null, url: null, status: 'stopped' };
    }

    const info: RuntimeInfo = {
      projectType,
      port,
      process: null,
      url: `http://localhost:${port}`,
      status: 'starting',
    };

    // Carry the previous run's tail across a restart — the reason a server
    // died is in the output from *before* it was restarted.
    const priorLogs = this.runtimes.get(key)?.logs || [];
    this.runtimes.set(key, { key, info, logs: priorLogs });
    this.emit('runtimeStatus', { key, status: 'starting', projectType, port });

    this.logger.info(`Starting ${projectType} runtime on port ${port} for ${key}`);

    const proc = spawn(startCmd.cmd, startCmd.args, {
      cwd: workspacePath,
      // Deliberately NOT `...process.env`: that handed every user-spawned
      // process ANTHROPIC_API_KEY and SPINFORGE_PARTNER_KEY, readable by any
      // code a project runs. Pass only what a dev server needs.
      env: {
        PATH: process.env['PATH'] ?? '',
        HOME: process.env['HOME'] ?? '',
        LANG: process.env['LANG'] ?? 'en_US.UTF-8',
        TMPDIR: process.env['TMPDIR'] ?? '/tmp',
        NODE_ENV: 'development',
        PORT: port.toString(),
        BROWSER: 'none', // Prevent CRA from opening browser
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    info.process = proc;

    // Watch stdout for "ready" signals
    proc.stdout?.on('data', (chunk: Buffer) => {
      const output = chunk.toString();
      this.logger.debug(`[${key}] stdout: ${output.substring(0, 200)}`);
      this.record(key, 'stdout', output);
      this.emit('runtimeOutput', { key, type: 'stdout', data: output });

      // Detect when server is ready
      if (info.status === 'starting' && this.isReadySignal(output, projectType)) {
        info.status = 'running';
        this.logger.info(`Runtime ready for ${key} at port ${port}`);
        this.emit('runtimeStatus', { key, status: 'running', url: info.url, projectType, port });
      }
    });

    proc.stderr?.on('data', (chunk: Buffer) => {
      const output = chunk.toString();
      this.logger.debug(`[${key}] stderr: ${output.substring(0, 200)}`);
      this.record(key, 'stderr', output);
      this.emit('runtimeOutput', { key, type: 'stderr', data: output });
    });

    proc.on('close', (code) => {
      this.logger.info(`Runtime exited for ${key} with code ${code}`);
      // Into the tail as well: a non-zero exit is the single most useful line
      // when reading back why a server is not running.
      this.record(key, code ? 'stderr' : 'stdout', `\n[process exited with code ${code}]\n`);
      info.status = 'stopped';
      info.process = null;
      if (info.port) {
        this.portAllocator.release(info.port);
      }
      this.runtimes.delete(key);
      this.emit('runtimeStatus', { key, status: 'stopped', code });
    });

    proc.on('error', (error) => {
      this.logger.error(`Runtime error for ${key}:`, error);
      info.status = 'error';
      info.error = error.message;
      this.emit('runtimeStatus', { key, status: 'error', error: error.message });
    });

    // Wait for it to be ready (timeout 60s)
    await this.waitForReady(key, 60000);

    return info;
  }

  /**
   * Check if output indicates the dev server is ready
   */
  private isReadySignal(output: string, projectType: ProjectType): boolean {
    const lower = output.toLowerCase();
    // Common ready signals across frameworks. Matches both "running at"
    // and "running on port" (Express generators default to the latter).
    return (
      lower.includes('ready in') ||
      lower.includes('compiled successfully') ||
      lower.includes('started server on') ||
      lower.includes('local:') ||
      lower.includes('listening on') ||
      lower.includes('listening at') ||
      lower.includes('running at') ||
      lower.includes('running on') ||
      lower.includes('web server started') ||
      lower.includes('serving at') ||
      lower.includes('server started') ||
      // Fallback: any log line containing the allocated port is a
      // reasonable signal the server is up.
      /port\s+\d{4,5}/.test(lower)
    );
  }

  /**
   * Wait for runtime to be ready
   */
  private waitForReady(key: string, timeout: number): Promise<void> {
    return new Promise((resolve) => {
      const entry = this.runtimes.get(key);
      if (!entry || entry.info.status === 'running') {
        resolve();
        return;
      }

      const timer = setTimeout(() => {
        this.removeListener('runtimeStatus', onStatus);
        // Assume ready even if no signal (some servers don't log clearly)
        if (entry.info.status === 'starting') {
          entry.info.status = 'running';
        }
        resolve();
      }, timeout);

      const onStatus = (event: any) => {
        if (event.key === key && (event.status === 'running' || event.status === 'error' || event.status === 'stopped')) {
          clearTimeout(timer);
          this.removeListener('runtimeStatus', onStatus);
          resolve();
        }
      };

      this.on('runtimeStatus', onStatus);
    });
  }

  /**
   * Stop a runtime
   */
  async stopRuntime(orgId: string, projectName: string): Promise<void> {
    const key = `${orgId}/${projectName}`;
    const entry = this.runtimes.get(key);
    if (!entry) return;

    const { info } = entry;
    if (info.process && !info.process.killed) {
      info.process.kill('SIGTERM');
      setTimeout(() => {
        if (info.process && !info.process.killed) {
          info.process.kill('SIGKILL');
        }
      }, 5000);
    }

    if (info.port) {
      this.portAllocator.release(info.port);
    }

    this.runtimes.delete(key);
    this.emit('runtimeStatus', { key, status: 'stopped' });
  }

  /**
   * Get runtime info for a project
   */
  getRuntime(orgId: string, projectName: string): RuntimeInfo | null {
    const key = `${orgId}/${projectName}`;
    return this.runtimes.get(key)?.info || null;
  }

  /** Append to a runtime's output tail, dropping the oldest past the cap. */
  private record(key: string, type: 'stdout' | 'stderr', data: string): void {
    const entry = this.runtimes.get(key);
    if (!entry) return;
    entry.logs.push({ ts: Date.now(), type, data });
    if (entry.logs.length > MAX_LOG_LINES) {
      entry.logs.splice(0, entry.logs.length - MAX_LOG_LINES);
    }
  }

  /**
   * Recent dev-server output for a project.
   *
   * Survives the process exiting, which is the case that matters: the runtime
   * is gone but its last words are why.
   */
  getLogs(
    orgId: string,
    projectName: string,
    opts: { limit?: number; errorsOnly?: boolean } = {},
  ): Array<{ ts: number; type: 'stdout' | 'stderr'; data: string }> {
    const entry = this.runtimes.get(`${orgId}/${projectName}`);
    if (!entry) return [];
    const rows = opts.errorsOnly ? entry.logs.filter((l) => l.type === 'stderr') : entry.logs;
    return rows.slice(-(opts.limit ?? 100));
  }

  /**
   * Run a command and wait for completion
   */
  private runCommand(cmd: string, args: string[], cwd: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const proc = spawn(cmd, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
      proc.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`${cmd} ${args.join(' ')} exited with code ${code}`));
      });
      proc.on('error', reject);
    });
  }

  /**
   * Shutdown all runtimes
   */
  async shutdown(): Promise<void> {
    this.logger.info('Shutting down all runtimes');
    const promises = Array.from(this.runtimes.keys()).map(key => {
      const [orgId, projectName] = key.split('/');
      return this.stopRuntime(orgId, projectName);
    });
    await Promise.all(promises);
  }
}
