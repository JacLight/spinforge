import * as dotenv from 'dotenv';
import * as path from 'path';

dotenv.config();

export interface AppConfig {
  server: {
    port: number;
    host: string;
    cors: {
      origin: string | string[];
      credentials: boolean;
      exposedHeaders: string[];
    };
    // Largest single Socket.IO frame accepted (file uploads/reads travel as
    // base64 data URIs over the socket).
    maxSocketPayloadBytes: number;
    // Browser-facing origin of this server, e.g. https://sm.spinforge.dev.
    // Only needed when the proxy in front rewrites Host and sends no
    // x-forwarded-host; the preview base is derived from the request otherwise.
    publicUrl: string;
  };

  session: {
    maxIdleTime: number;
    maxSessionDuration: number;
    workspaceBasePath: string;
    claudeExecutablePath: string;
  };

  resources: {
    maxConcurrentSessions: number;
    maxQueueSize: number;
    maxMemoryUsagePercent: number;
    maxCpuUsagePercent: number;
    sessionTimeoutMs: number;
    queueTimeoutMs: number;
  };

  persistence: {
    redisUrl?: string;
    fallbackToFile: boolean;
    persistencePath: string;
    ttl: number;
  };

  claude: {
    model: string;
    maxTurns: number;
    permissionMode: string; // 'auto' | 'accept-all'
  };

  logging: {
    level: string;
    directory: string;
  };
}

const config: AppConfig = {
  server: {
    port: parseInt(process.env['SESSION_MANAGER_PORT'] || '5600', 10),
    host: process.env['SESSION_MANAGER_HOST'] || '0.0.0.0',
    cors: {
      // The studio is served from a different origin in production — a static
      // site on SpinForge talking to this container on a VM. Its origin has to
      // be listed here or the browser blocks the API calls *and* the Socket.IO
      // upgrade, which presents as "connected" in the UI and nothing working.
      //
      // The localhost defaults are for development only; set CORS_ORIGIN to
      // the studio's public origin in production.
      origin:
        process.env['CORS_ORIGIN']?.split(',').map((o) => o.trim()).filter(Boolean) ||
        ['http://localhost:3000', 'http://localhost:5173'],
      credentials: true,
      // Cross-origin, the browser hides every response header except a short
      // safelist. The studio reads the artifact's real filename off
      // Content-Disposition — without this it can't see it, and an .apk saves
      // as a .zip nobody can install.
      exposedHeaders: ['Content-Disposition'],
    },
    maxSocketPayloadBytes: parseInt(
      process.env['MAX_SOCKET_PAYLOAD_BYTES'] || String(64 * 1024 * 1024),
      10
    ),
    publicUrl: (process.env['PUBLIC_URL'] || '').trim(),
  },

  session: {
    maxIdleTime: parseInt(process.env['MAX_IDLE_TIME'] || '1800000', 10), // 30 minutes
    maxSessionDuration: parseInt(process.env['MAX_SESSION_DURATION'] || '14400000', 10), // 4 hours
    workspaceBasePath: process.env['WORKSPACE_BASE_PATH'] || path.join(process.cwd(), 'workspaces'),
    claudeExecutablePath: process.env['CLAUDE_EXECUTABLE_PATH'] || 'claude',
  },

  resources: {
    maxConcurrentSessions: parseInt(process.env['MAX_CONCURRENT_SESSIONS'] || '50', 10),
    maxQueueSize: parseInt(process.env['MAX_QUEUE_SIZE'] || '100', 10),
    maxMemoryUsagePercent: parseInt(process.env['MAX_MEMORY_USAGE_PERCENT'] || '80', 10),
    maxCpuUsagePercent: parseInt(process.env['MAX_CPU_USAGE_PERCENT'] || '75', 10),
    sessionTimeoutMs: parseInt(process.env['SESSION_TIMEOUT_MS'] || '300000', 10), // 5 minutes
    queueTimeoutMs: parseInt(process.env['QUEUE_TIMEOUT_MS'] || '60000', 10) // 1 minute
  },

  persistence: {
    redisUrl: process.env['REDIS_URL'],
    fallbackToFile: process.env['FALLBACK_TO_FILE'] !== 'false',
    persistencePath: process.env['PERSISTENCE_PATH'] || path.join(process.cwd(), 'data/sessions'),
    ttl: parseInt(process.env['SESSION_TTL'] || '86400', 10) // 24 hours
  },

  claude: {
    // Empty by default so no --model flag is passed and the CLI picks its own
    // current default. A pinned dated id silently stops existing.
    model: process.env['CLAUDE_MODEL'] || '',
    maxTurns: parseInt(process.env['CLAUDE_MAX_TURNS'] || '25', 10),
    permissionMode: process.env['CLAUDE_PERMISSION_MODE'] || 'auto',
  },

  logging: {
    level: process.env['LOG_LEVEL'] || 'info',
    directory: process.env['LOG_DIRECTORY'] || path.join(process.cwd(), 'logs')
  }
};

export default config;