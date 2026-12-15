/**
 * Deploys/reaps an AI employee as a Nomad job — the "agent" workload type.
 *
 * Unlike a hosting container, an employee is OUTBOUND-only: it dials AppMint's
 * chat socket and calls AppMint APIs. Nothing connects *to* it, so the job has
 * no ports, Consul service, or health check — just a task running the
 * connector image with the employee's config in env.
 *
 * Job id: employee-<customerId>-<employeeId>  (mirrors customer-<cid>-<slug>).
 */
class AgentDeployService {
  constructor({ logger, nomadAddr, datacenter, agentImage } = {}) {
    this.logger = logger || console;
    this.nomadAddr = nomadAddr || process.env.NOMAD_ADDR || 'http://127.0.0.1:4646';
    this.datacenter = datacenter || process.env.NOMAD_DATACENTER || 'spinforge-dc1';
    this.agentImage = agentImage || process.env.AGENT_IMAGE
      || '192.168.88.171:5000/spinforge/workforce-runtime:latest';
    // Pin employee jobs to an isolated node pool if configured (they run
    // untrusted-ish agent work — keep them off the control-plane nodes).
    this.nodeClass = process.env.AGENT_NODE_CLASS || '';
    // Ambient Claude auth (same as vibe-studio): bind-mount the host's
    // ~/.claude/.credentials.json into the agent. Only the node that has the
    // file can run employees, so pin them there.
    this.credsHostPath = process.env.CLAUDE_HOST_CREDS_PATH || '/home/imzee/.claude/.credentials.json';
    this.credsNode = process.env.CLAUDE_CREDS_NODE || 'spinforge-01';
  }

  jobId(customerId, employeeId) { return `employee-${customerId}-${employeeId}`; }

  /**
   * @param {object} employee  registry record
   * @param {object} secrets   { appmintPassword?, appmintToken?, anthropicApiKey? }
   */
  async deploy(employee, secrets = {}) {
    const id = this.jobId(employee.customerId, employee.employeeId);
    const env = {
      APPMINT_URL: employee.appmintUrl,
      ORG_ID: employee.orgId,
      EMPLOYEE_EMAIL: employee.email,
      PERSONA: employee.profile?.persona || '',
      // Forked session-manager runtime config (per-conversation workspaces).
      WORKSPACE_BASE_PATH: '/data/workspaces',
      PERSISTENCE_PATH: '/data/sessions',
      LOG_DIRECTORY: '/data/logs',
      CLAUDE_EXECUTABLE_PATH: 'claude',
      // Identity + Redis so the agent can tail its owner-comms inbox.
      CUSTOMER_ID: employee.customerId,
      EMPLOYEE_ID: employee.employeeId,
      REDIS_HOST: process.env.REDIS_HOST || '192.168.88.170',
      REDIS_PORT: String(process.env.REDIS_PORT || 16378),
      REDIS_DB: String(process.env.REDIS_DB ?? 1),
      // Where the runtime finds the mounted subscription credentials.
      CLAUDE_CREDENTIALS_FILE: '/seed/.credentials.json',
    };
    if (secrets.appmintPassword) env.EMPLOYEE_PASSWORD = secrets.appmintPassword;
    if (secrets.appmintToken) env.EMPLOYEE_TOKEN = secrets.appmintToken;
    // Brain auth = the shared Claude SUBSCRIPTION credentials (same concept as
    // vibe-studio/session-manager), injected from the platform secret on the
    // workforce-api job — never a per-employee API key.
    if (process.env.CLAUDE_CREDENTIALS_JSON) env.CLAUDE_CREDENTIALS_JSON = process.env.CLAUDE_CREDENTIALS_JSON;

    const constraints = [];
    if (this.nodeClass) constraints.push({ LTarget: '${node.class}', Operand: '=', RTarget: this.nodeClass });
    // Pin to the node that holds the ambient Claude credentials file.
    if (this.credsNode) constraints.push({ LTarget: '${attr.unique.hostname}', Operand: '=', RTarget: this.credsNode });

    const jobSpec = {
      ID: id,
      Name: id,
      Type: 'service',
      Datacenters: [this.datacenter],
      ...(constraints.length ? { Constraints: constraints } : {}),
      TaskGroups: [{
        Name: 'agent',
        Count: 1,
        Tasks: [{
          Name: 'agent',
          Driver: 'docker',
          Config: {
            image: this.agentImage,
            // Ambient Claude auth: read-only bind-mount of the host creds file
            // (like session-manager reads ~/.claude on .180). uid 1000 both sides.
            mounts: [{
              type: 'bind',
              source: this.credsHostPath,
              target: '/seed/.credentials.json',
              readonly: true,
            }],
          },
          Env: env,
          Resources: { CPU: 300, MemoryMB: 512 },
        }],
        RestartPolicy: { Attempts: 5, Interval: 300_000_000_000, Delay: 15_000_000_000, Mode: 'delay' },
        ReschedulePolicy: { Attempts: 0, Unlimited: true, Delay: 15_000_000_000, DelayFunction: 'constant' },
      }],
      Meta: {
        spinforge_workforce: 'true',
        customer_id: employee.customerId,
        employee_id: employee.employeeId,
        org_id: employee.orgId || '',
      },
    };

    const resp = await fetch(`${this.nomadAddr}/v1/jobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ Job: jobSpec }),
    });
    if (!resp.ok) throw new Error(`nomad deploy ${resp.status}: ${await resp.text()}`);
    return { jobId: id, ...(await resp.json()) };
  }

  async reap(customerId, employeeId) {
    const id = this.jobId(customerId, employeeId);
    const resp = await fetch(`${this.nomadAddr}/v1/job/${id}?purge=true`, { method: 'DELETE' });
    if (!resp.ok && resp.status !== 404) {
      throw new Error(`nomad reap ${resp.status}: ${await resp.text()}`);
    }
    return { jobId: id, reaped: true };
  }

  async status(customerId, employeeId) {
    const id = this.jobId(customerId, employeeId);
    const resp = await fetch(`${this.nomadAddr}/v1/job/${id}/allocations`);
    if (resp.status === 404) return { running: false, allocations: [] };
    if (!resp.ok) throw new Error(`nomad status ${resp.status}`);
    const allocs = await resp.json();
    const active = allocs.filter((a) => a.ClientStatus === 'running');
    return {
      running: active.length > 0,
      allocations: allocs.map((a) => ({ id: a.ID, status: a.ClientStatus, desired: a.DesiredStatus })),
    };
  }

  async _runningAllocId(customerId, employeeId) {
    const id = this.jobId(customerId, employeeId);
    const resp = await fetch(`${this.nomadAddr}/v1/job/${id}/allocations`);
    if (!resp.ok) return null;
    const allocs = await resp.json();
    const a = allocs.find((x) => x.ClientStatus === 'running') || allocs[0];
    return a?.ID || null;
  }

  // Tail the agent task's stdout — the connector's own log stream.
  async logs(customerId, employeeId, { lines = 300 } = {}) {
    const allocId = await this._runningAllocId(customerId, employeeId);
    if (!allocId) return { running: false, logs: '' };
    const url = `${this.nomadAddr}/v1/client/fs/logs/${allocId}?task=agent&type=stdout&plain=true&origin=end&offset=60000`;
    const resp = await fetch(url).catch(() => null);
    const text = resp && resp.ok ? await resp.text() : '';
    return { running: true, allocId, logs: text.split('\n').slice(-lines).join('\n') };
  }

  // Live CPU/memory of the running agent.
  async stats(customerId, employeeId) {
    const allocId = await this._runningAllocId(customerId, employeeId);
    if (!allocId) return { running: false };
    const resp = await fetch(`${this.nomadAddr}/v1/client/allocation/${allocId}/stats`).catch(() => null);
    if (!resp || !resp.ok) return { running: false };
    const s = await resp.json();
    const cpu = s?.ResourceUsage?.CpuStats?.Percent;
    const mem = s?.ResourceUsage?.MemoryStats?.RSS;
    return {
      running: true,
      cpuPercent: cpu != null ? Math.round(cpu * 10) / 10 : null,
      memoryMB: mem != null ? Math.round(mem / 1048576) : null,
    };
  }

  // start/stop/restart. restart keeps the same env (creds) via alloc restart.
  async control(customerId, employeeId, action) {
    const id = this.jobId(customerId, employeeId);
    if (action === 'stop') {
      const r = await fetch(`${this.nomadAddr}/v1/job/${id}?purge=false`, { method: 'DELETE' });
      return { ok: r.ok || r.status === 404, action };
    }
    if (action === 'restart') {
      const allocId = await this._runningAllocId(customerId, employeeId);
      if (!allocId) return { ok: false, action, error: 'not running' };
      const r = await fetch(`${this.nomadAddr}/v1/client/allocation/${allocId}/restart`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{}',
      });
      return { ok: r.ok, action };
    }
    return { ok: false, error: 'unknown_action' };
  }
}

module.exports = AgentDeployService;
