/**
 * Background deploy job runner.
 *
 * A "deploy job" is the durable, server-side state of a single deploy. The
 * UI starts a job, gets a `jobId` back immediately, and can disconnect or
 * close the tab freely — the deploy keeps running on the server. Reopening
 * the drawer fetches the latest job for the project and reconnects to its
 * event stream so the user sees real-time progress without losing state.
 *
 * Persistence: jobs live in memory + on disk under
 * `${workspaceBasePath}/${orgId}/${projectName}/.vibe/deploy-jobs/<jobId>.json`
 * so they survive a session-manager restart.
 */
import { v4 as uuidv4 } from 'uuid';
import { EventEmitter } from 'events';
import path from 'path';
import fs from 'fs-extra';
import config from '../config/config.js';
import { Logger } from '../utils/logger.js';
import {
  deployProviders,
  resolveWorkspace,
  type DeployStepEvent,
  type DeployStepName,
  type DeployStepStatus,
  type DeployResult,
} from './deploy.service.js';

const logger = new Logger('DeployJobs');

export type DeployJobStatus = 'queued' | 'running' | 'succeeded' | 'failed';

export interface DeployJob {
  id: string;
  provider: string;
  orgId: string;
  projectName: string;
  /** Detected project type, carried through to the build pipeline shape. */
  projectType?: string;
  productionUrl?: string;
  config?: Record<string, any>;
  customerId: string;
  /** Custom domains synced to SpinForge for this deploy. */
  aliases?: string[];
  status: DeployJobStatus;
  /** All step events emitted so far, in order. */
  events: DeployStepEvent[];
  result?: DeployResult;
  startedAt: string;
  updatedAt: string;
  completedAt?: string;
}

class DeployJobsService extends EventEmitter {
  /** jobId → in-memory job state. */
  private jobs = new Map<string, DeployJob>();

  /**
   * Sidecar map for customer auth tokens. Kept separate from the persisted
   * DeployJob so the JWT never touches disk. Cleared when the job completes.
   */
  private jobTokens = new Map<string, string>();

  /**
   * Live event subscribers — keyed by jobId. Each subscriber receives every
   * `step` event the running job emits. We also flush the existing event
   * history on subscribe so a late-joining client catches up.
   */
  private subscribers = new Map<string, Set<(event: DeployStepEvent) => void>>();

  /** Folder for a project's persisted deploy job files. */
  private dirFor(orgId: string, projectName: string): string {
    return path.join(
      config.session.workspaceBasePath,
      orgId,
      projectName,
      '.vibe',
      'deploy-jobs',
    );
  }

  private fileFor(orgId: string, projectName: string, jobId: string): string {
    return path.join(this.dirFor(orgId, projectName), `${jobId}.json`);
  }

  /** Persist a job to disk so it survives a restart. */
  private async persist(job: DeployJob): Promise<void> {
    try {
      await fs.ensureDir(this.dirFor(job.orgId, job.projectName));
      await fs.writeJson(this.fileFor(job.orgId, job.projectName, job.id), job, {
        spaces: 2,
      });
    } catch (err) {
      logger.warn(`Failed to persist deploy job ${job.id}: ${err}`);
    }
  }

  /** Load all persisted jobs into memory at startup. */
  async loadAll(): Promise<void> {
    try {
      const root = config.session.workspaceBasePath;
      if (!(await fs.pathExists(root))) return;
      const orgs = await fs.readdir(root);
      for (const orgId of orgs) {
        const orgPath = path.join(root, orgId);
        const stat = await fs.stat(orgPath).catch(() => null);
        if (!stat?.isDirectory()) continue;
        const projects = await fs.readdir(orgPath);
        for (const projectName of projects) {
          const dir = this.dirFor(orgId, projectName);
          if (!(await fs.pathExists(dir))) continue;
          const files = await fs.readdir(dir);
          for (const file of files) {
            if (!file.endsWith('.json')) continue;
            try {
              const job = await fs.readJson(path.join(dir, file));
              if (job?.id) {
                // Mark crashed jobs as failed (they were running when the
                // server died)
                if (job.status === 'running') {
                  job.status = 'failed';
                  job.completedAt = new Date().toISOString();
                  job.result = {
                    success: false,
                    error: 'Deploy interrupted by server restart',
                  };
                }
                this.jobs.set(job.id, job);
              }
            } catch {
              /* ignore corrupted files */
            }
          }
        }
      }
      logger.info(`Loaded ${this.jobs.size} deploy job(s) from disk`);
    } catch (err) {
      logger.warn(`Failed to load deploy jobs: ${err}`);
    }
  }

  /** Get a single job by id (or null). */
  get(jobId: string): DeployJob | null {
    return this.jobs.get(jobId) || null;
  }

  /** List jobs for a specific project, most recent first. */
  listForProject(orgId: string, projectName: string): DeployJob[] {
    return Array.from(this.jobs.values())
      .filter((j) => j.orgId === orgId && j.projectName === projectName)
      .sort((a, b) => (b.startedAt > a.startedAt ? 1 : -1));
  }

  /** Get the most recent job for a project, if any. */
  latestForProject(orgId: string, projectName: string): DeployJob | null {
    const list = this.listForProject(orgId, projectName);
    return list[0] || null;
  }

  /** Subscribe to live step events for a job. Returns an unsubscribe fn. */
  subscribe(jobId: string, listener: (event: DeployStepEvent) => void): () => void {
    let set = this.subscribers.get(jobId);
    if (!set) {
      set = new Set();
      this.subscribers.set(jobId, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) this.subscribers.delete(jobId);
    };
  }

  private dispatch(jobId: string, event: DeployStepEvent): void {
    const set = this.subscribers.get(jobId);
    if (!set) return;
    for (const listener of set) {
      try {
        listener(event);
      } catch (err) {
        logger.warn(`Subscriber error: ${err}`);
      }
    }
  }

  /**
   * Kick off a new deploy job in the background. Returns the new jobId
   * immediately; the actual work runs asynchronously.
   */
  async start(opts: {
    provider: string;
    orgId: string;
    projectName: string;
    /** Detected project type — decides which SpinBuild pipeline shape to use. */
    projectType?: string;
    /** The SpinForge hostname AppMint publishes for this dev env. */
    productionUrl?: string;
    /** Per-project hosting settings. */
    config?: Record<string, any>;
    customerId: string;
    /** End user's AppMint JWT — required for partner-mode SpinForge auth. Never persisted. */
    customerToken: string;
    /** Custom domains for SpinForge to route to this site. Pass-through from UI. */
    aliases?: string[];
  }): Promise<DeployJob> {
    const provider = deployProviders[opts.provider];
    if (!provider) {
      throw new Error(`Unknown deploy provider: ${opts.provider}`);
    }
    if (!opts.customerToken) {
      throw new Error('customerToken is required');
    }
    let workspacePath: string;
    try {
      workspacePath = resolveWorkspace(opts.orgId, opts.projectName);
    } catch (err: any) {
      throw new Error(err?.message || 'invalid project');
    }
    if (!(await fs.pathExists(workspacePath))) {
      throw new Error('project not found');
    }

    const jobId = uuidv4();
    const now = new Date().toISOString();
    const job: DeployJob = {
      id: jobId,
      provider: opts.provider,
      orgId: opts.orgId,
      projectName: opts.projectName,
      projectType: opts.projectType,
      productionUrl: opts.productionUrl,
      config: opts.config,
      customerId: opts.customerId,
      aliases: opts.aliases,
      status: 'running',
      events: [],
      startedAt: now,
      updatedAt: now,
    };
    this.jobs.set(jobId, job);
    this.jobTokens.set(jobId, opts.customerToken);
    await this.persist(job);

    // Run async — don't await
    void this.run(job, workspacePath);
    return job;
  }

  private async run(job: DeployJob, workspacePath: string): Promise<void> {
    const provider = deployProviders[job.provider];
    if (!provider) return;

    const recordEvent = (
      step: DeployStepName,
      status: DeployStepStatus,
      extra: Partial<DeployStepEvent> = {},
    ) => {
      const event: DeployStepEvent = {
        step,
        status,
        timestamp: new Date().toISOString(),
        ...extra,
      };
      job.events.push(event);
      job.updatedAt = event.timestamp;
      // Best-effort persist after each event so reloads see fresh state
      void this.persist(job);
      this.dispatch(job.id, event);
    };

    const customerToken = this.jobTokens.get(job.id) || '';

    try {
      const result = await provider.deploy(
        {
          orgId: job.orgId,
          projectName: job.projectName,
          projectType: job.projectType,
          productionUrl: job.productionUrl,
          config: job.config,
          workspacePath,
          customerId: job.customerId,
          customerToken,
          aliases: job.aliases,
        },
        // emit callback — re-shape into the recorded event format
        (event) => {
          recordEvent(event.step, event.status, {
            message: event.message,
            progress: event.progress,
            url: event.url,
            domain: event.domain,
            error: event.error,
          });
        },
      );

      job.result = result;
      job.status = result.success ? 'succeeded' : 'failed';
      job.completedAt = new Date().toISOString();

      recordEvent('done', result.success ? 'complete' : 'error', {
        message: result.success ? 'Live!' : result.error,
        url: result.url,
        domain: result.domain,
        error: result.error,
      });
    } catch (err: any) {
      job.status = 'failed';
      job.completedAt = new Date().toISOString();
      job.result = { success: false, error: err?.message || 'deploy failed' };
      recordEvent('done', 'error', { error: err?.message || 'deploy failed' });
    } finally {
      // Drop the in-memory token as soon as the job is done — we never
      // persist it and there's no reason to keep it around.
      this.jobTokens.delete(job.id);
    }
  }
}

export const deployJobs = new DeployJobsService();

// Hydrate persisted jobs at module load
void deployJobs.loadAll();
