#!/usr/bin/env node
/**
 * MCP tools the in-session agent uses to manage its own projects.
 *
 * Creating a dev env, building it and checking on the build used to be things
 * only a human could do by clicking in the studio. That capped the agent at
 * "write files and wait" — it could not set up a project or find out whether
 * what it wrote actually builds. These tools close that loop.
 *
 * Spoken over stdio as line-delimited JSON-RPC, which is all MCP needs; the
 * official SDK would be one more dependency for ~100 lines of protocol.
 *
 * Identity comes from the environment the bridge spawns us with — the agent
 * never sees or handles the user's token:
 *   SM_URL, SM_ORG_ID, SM_CUSTOMER_TOKEN, SM_CUSTOMER_ID, SM_PROJECT_NAME
 */

const SM = process.env.SM_URL || 'http://localhost:3750';
const ORG = process.env.SM_ORG_ID || '';
const TOKEN = process.env.SM_CUSTOMER_TOKEN || '';
const CUSTOMER_ID = process.env.SM_CUSTOMER_ID || '';
const CURRENT = process.env.SM_PROJECT_NAME || '';

const auth = () => ({
  'Content-Type': 'application/json',
  ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}),
});

async function call(method, path, body) {
  const res = await fetch(`${SM}${path}`, {
    method,
    headers: auth(),
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 2000) }; }
  if (!res.ok) {
    const err = data?.error || data?.message || `HTTP ${res.status}`;
    throw new Error(err);
  }
  return data;
}

const TOOLS = [
  {
    name: 'create_project',
    description:
      'Create a new dev environment (project). Registers it with AppMint, creates the ' +
      'workspace, and returns the preview and live hostnames. Use this instead of asking ' +
      'the user to create a project in the UI. Passing a description skips the HTML ' +
      'starter files so you can scaffold whatever framework the project actually needs.',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description:
            'Project name. Becomes part of the hostname, so lowercase letters, digits ' +
            'and hyphens only.',
        },
        description: {
          type: 'string',
          description: 'What the project is. Provide this when you intend to scaffold it yourself.',
        },
        title: { type: 'string', description: 'Human-readable name. Defaults to the project name.' },
        kind: { type: 'string', enum: ['app', 'design'], description: 'Defaults to app.' },
      },
      required: ['name'],
    },
  },
  {
    name: 'list_projects',
    description: 'List the dev environments in this org, with their framework and hostnames.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'build_project',
    description:
      'Build and publish a project. Every build goes to the preview hostname — going live ' +
      'is a separate, explicit promotion the user makes. Returns a jobId; poll it with ' +
      'build_status. Set target to "android" to compile an installable APK instead of a ' +
      'site (Flutter only) — that produces a downloadable artifact and no URL.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Project to build. Defaults to the current one.' },
        target: { type: 'string', enum: ['web', 'android', 'ios'], description: 'Defaults to web.' },
      },
    },
  },
  {
    name: 'build_status',
    description:
      'Check a build started by build_project. Poll this rather than assuming a build ' +
      'succeeded.\n\n' +
      'Read two things separately, because they fail independently:\n' +
      '  • stages[] — each pipeline stage with its own status and error. A stage can fail ' +
      'while the others pass; the failing one carries the reason.\n' +
      '  • health — whether the deployed host is actually answering. "serving" means it ' +
      'responds; "pending" means every stage succeeded but nothing is answering yet, which ' +
      'usually means the app is crashing at startup. A successful deploy with health ' +
      '"pending" is NOT done — check again, and if it stays pending the app is broken.',
    inputSchema: {
      type: 'object',
      properties: { jobId: { type: 'string' } },
      required: ['jobId'],
    },
  },
  {
    name: 'build_logs',
    description:
      'The real build output for one build — the npm/vite/compiler log. Use this ' +
      'whenever a build fails: the job step log and the stage status only say ' +
      '"build failed", and the stage error can be a bare runner message. What ' +
      'actually broke is in here.',
    inputSchema: {
      type: 'object',
      properties: {
        buildId: { type: 'string' },
        stageId: { type: 'string', description: 'Defaults to the failing stage.' },
        name: { type: 'string', description: 'Defaults to the current project.' },
      },
      required: ['buildId'],
    },
  },
  {
    name: 'runtime_logs',
    description:
      'Output from the project dev server: stdout, stderr, and the exit code if it died. ' +
      'This is where a crash on startup, a port conflict or a compile error actually ' +
      'appears — the preview just shows a blank page. Survives the process exiting, so ' +
      'read it after a failure. Set errorsOnly to see stderr alone.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Defaults to the current project.' },
        errorsOnly: { type: 'boolean' },
        limit: { type: 'number', description: 'How many recent lines. Default 100, max 300.' },
      },
    },
  },
  {
    name: 'list_builds',
    description:
      'Build history for a project: id, status, when it ran, whether it is the one currently ' +
      'serving, and any stage error. Use this to find out why an earlier build failed.',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string', description: 'Defaults to the current project.' } },
    },
  },
];

async function runTool(name, args = {}) {
  const project = args.name || CURRENT;

  switch (name) {
    case 'create_project': {
      // The Authorization header carries the user's token, which is what
      // registers the project with AppMint as well as creating the workspace.
      // Without that record every deploy fails partner auth.
      return call('POST', '/api/dev-envs', {
        orgId: ORG,
        projectName: args.name,
        title: args.title || args.name,
        description: args.description,
        kind: args.kind || 'app',
      });
    }

    case 'list_projects':
      return call('GET', `/api/dev-envs/${encodeURIComponent(ORG)}`);

    case 'build_project': {
      if (!project) throw new Error('No project name given and no current project');
      return call(
        'POST',
        `/api/deploy/spinforge/${encodeURIComponent(ORG)}/${encodeURIComponent(project)}`,
        { customerId: CUSTOMER_ID || ORG, buildTarget: args.target || 'web' },
      );
    }

    case 'build_status':
      return call('GET', `/api/deploy/job/${encodeURIComponent(args.jobId)}`);

    case 'build_logs': {
      if (!project) throw new Error('No project name given and no current project');
      return call(
        'GET',
        `/api/deploy/spinforge/${encodeURIComponent(ORG)}/${encodeURIComponent(project)}` +
          `/builds/${encodeURIComponent(args.buildId)}/log` +
          (args.stageId ? `?stageId=${encodeURIComponent(args.stageId)}` : ''),
      );
    }

    case 'runtime_logs': {
      if (!project) throw new Error('No project name given and no current project');
      const qs = new URLSearchParams();
      if (args.errorsOnly) qs.set('errorsOnly', 'true');
      if (args.limit) qs.set('limit', String(args.limit));
      const q = qs.toString();
      return call(
        'GET',
        `/api/runtime/${encodeURIComponent(ORG)}/${encodeURIComponent(project)}/logs` +
          (q ? `?${q}` : ''),
      );
    }

    case 'list_builds': {
      if (!project) throw new Error('No project name given and no current project');
      return call(
        'GET',
        `/api/deploy/spinforge/${encodeURIComponent(ORG)}/${encodeURIComponent(project)}/builds`,
      );
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

/* ── JSON-RPC over stdio ────────────────────────────────────────────── */

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

async function handle(msg) {
  const { id, method, params } = msg;

  // Notifications have no id and expect no reply.
  if (id === undefined) return;

  try {
    if (method === 'initialize') {
      return send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'vibe-projects', version: '1.0.0' },
        },
      });
    }

    if (method === 'tools/list') {
      return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    }

    if (method === 'tools/call') {
      const result = await runTool(params?.name, params?.arguments || {});
      return send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] },
      });
    }

    if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });

    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  } catch (err) {
    // Tool failures come back as content, not protocol errors: the agent needs
    // to read the reason and adjust, not see the tool call itself break.
    if (method === 'tools/call') {
      return send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true },
      });
    }
    send({ jsonrpc: '2.0', id, error: { code: -32603, message: err.message } });
  }
}

let buf = '';
process.stdin.on('data', (chunk) => {
  buf += chunk.toString();
  let nl;
  while ((nl = buf.indexOf('\n')) !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    void handle(msg);
  }
});
process.stdin.on('end', () => process.exit(0));
