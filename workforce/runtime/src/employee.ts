/**
 * Workforce employee runtime — forked from session-manager.
 *
 * Same core as vibe-studio's backend (claude in a per-conversation workspace,
 * subscription auth, session lifecycle) but with the studio Socket.IO server
 * replaced by the AppMint chat channel. The employee is configured entirely by
 * env at deploy time (see workforce/api AgentDeployService).
 */
import fs from 'fs-extra';
import * as path from 'path';
import * as os from 'os';
import config from './config/config.js';
import { SessionManager } from './services/session-manager.service.js';
import { AppMintChannel } from './channels/appmint-channel.service.js';
import { Logger } from './utils/logger.js';

const logger = new Logger('EmployeeRuntime');

// Claude auth — the SAME concept vibe-studio/session-manager use: the Claude
// subscription credentials file (OAuth), NOT an API key. The platform injects
// the exact ~/.claude/.credentials.json contents via env.
function installClaudeCredentials(): void {
  // Two sources, both the SAME subscription token vibe-studio uses:
  //   CLAUDE_CREDENTIALS_JSON  — the raw creds JSON injected via env (platform secret)
  //   CLAUDE_CREDENTIALS_FILE  — a read-only bind-mount of the host's
  //                              ~/.claude/.credentials.json (ambient, like .180)
  let creds = process.env['CLAUDE_CREDENTIALS_JSON'];
  const file = process.env['CLAUDE_CREDENTIALS_FILE'];
  let source = 'env';
  if (!creds && file && fs.existsSync(file)) {
    try { creds = fs.readFileSync(file, 'utf8'); source = `mount ${file}`; } catch (e: any) { logger.error(`cannot read ${file}: ${e.message}`); }
  }
  if (!creds) { logger.warn('no claude credentials (env or mount) — claude will rely on ambient auth'); return; }
  try {
    const home = process.env['HOME'] || os.homedir() || '/root';
    fs.ensureDirSync(path.join(home, '.claude'));
    // Copy into the writable home so claude can refresh the token itself.
    fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), creds, { mode: 0o600 });
    delete process.env['ANTHROPIC_API_KEY'];
    logger.info(`claude subscription credentials installed from ${source} (same as vibe-studio)`);
  } catch (e: any) {
    logger.error(`failed to install claude credentials: ${e.message}`);
  }
}

async function main(): Promise<void> {
  installClaudeCredentials();
  fs.ensureDirSync(config.session.workspaceBasePath);

  const sessionManager = new SessionManager(config.session);
  const channel = new AppMintChannel(sessionManager);
  await channel.start();
  logger.info('employee runtime online');

  const shutdown = async () => { logger.info('shutting down'); await sessionManager.shutdown(); process.exit(0); };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((e) => { logger.error(`FATAL ${e.message}`); process.exit(1); });
