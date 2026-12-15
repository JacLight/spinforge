import express from 'express';
import { createServer } from 'http';
import { Server as SocketIOServer } from 'socket.io';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import * as fs from 'fs-extra';

import config from './config/config.js';
import { SessionManager } from './services/session-manager.service.js';
import { SocketToClaudeBridge } from './services/bridge.service.js';
import { ResourceManager } from './services/resource-manager.service.js';
import { SessionPersistence } from './services/persistence.service.js';
import { Logger } from './utils/logger.js';
import { setupRoutes } from './routes/index.js';

class SessionManagerServer {
  private app: express.Application;
  private server: any;
  private io: SocketIOServer;
  private sessionManager: SessionManager;
  private bridge: SocketToClaudeBridge;
  private resourceManager: ResourceManager;
  private persistence: SessionPersistence;
  private logger: Logger;

  constructor() {
    this.logger = new Logger('SessionManagerServer');
    this.app = express();
    this.server = createServer(this.app);
    
    // Initialize Socket.IO
    this.io = new SocketIOServer(this.server, {
      cors: config.server.cors,
      transports: ['websocket', 'polling'],
      // Files move over this socket as base64 data URIs (~1.37x the byte size),
      // so socket.io's 1 MB default silently killed the connection for any
      // image past ~730 KB — the client just saw "Not connected". 64 MB covers
      // screenshots and media without letting a single frame exhaust memory.
      maxHttpBufferSize: config.server.maxSocketPayloadBytes
    });

    // Initialize services
    this.sessionManager = new SessionManager(config.session);
    this.resourceManager = new ResourceManager(this.sessionManager, config.resources);
    this.persistence = new SessionPersistence(config.persistence);
    this.bridge = new SocketToClaudeBridge(this.io, this.sessionManager);

    this.setupMiddleware();
    this.setupEventHandlers();
    this.ensureDirectories();
  }

  private setupMiddleware(): void {
    // Security middleware
    this.app.use(helmet({
      contentSecurityPolicy: false // Disable for development
    }));
    
    // CORS
    this.app.use(cors(config.server.cors));
    
    // Compression
    this.app.use(compression());
    
    // Body parsing
    this.app.use(express.json({ limit: '10mb' }));
    this.app.use(express.urlencoded({ extended: true, limit: '10mb' }));
    
    // Request logging
    this.app.use((req, res, next) => {
      this.logger.info(`${req.method} ${req.path}`);
      next();
    });

    // Setup API routes
    setupRoutes(this.app, {
      sessionManager: this.sessionManager,
      resourceManager: this.resourceManager,
      persistence: this.persistence,
      bridge: this.bridge,
      io: this.io,
    });

    // Health check endpoint
    this.app.get('/health', (req, res) => {
      const metrics = this.resourceManager.getMetrics();
      res.json({
        status: 'healthy',
        uptime: process.uptime(),
        metrics,
        timestamp: new Date().toISOString()
      });
    });

    // Catch-all: redirect to frontend or show helpful message
    this.app.use((req, res, next) => {
      // Skip if it's a socket.io request or API route
      if (req.path.startsWith('/socket.io') || req.path.startsWith('/api')) {
        return next();
      }

      const frontendUrl = process.env['FRONTEND_URL'] || 'http://localhost:5173';
      const redirectUrl = `${frontendUrl}${req.path}`;

      // Return HTML with auto-redirect
      res.status(200).send(`
<!DOCTYPE html>
<html>
<head>
  <title>Redirecting to Vibe Studio...</title>
  <meta http-equiv="refresh" content="2;url=${redirectUrl}">
  <style>
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      display: flex;
      justify-content: center;
      align-items: center;
      height: 100vh;
      margin: 0;
      background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
      color: white;
    }
    .container {
      text-align: center;
      padding: 40px;
      background: rgba(255,255,255,0.1);
      border-radius: 16px;
      backdrop-filter: blur(10px);
    }
    h1 { margin-bottom: 16px; }
    p { opacity: 0.9; margin-bottom: 24px; }
    a {
      display: inline-block;
      padding: 12px 24px;
      background: white;
      color: #764ba2;
      text-decoration: none;
      border-radius: 8px;
      font-weight: 600;
      transition: transform 0.2s;
    }
    a:hover { transform: scale(1.05); }
    .note {
      margin-top: 24px;
      font-size: 12px;
      opacity: 0.7;
    }
  </style>
</head>
<body>
  <div class="container">
    <h1>Session Manager API</h1>
    <p>This is the backend API server. You probably want the frontend.</p>
    <a href="${redirectUrl}">Go to Vibe Studio</a>
    <p class="note">Redirecting automatically in 2 seconds...</p>
  </div>
</body>
</html>
      `);
    });

    // Error handling
    this.app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
      this.logger.error('Express error:', err);
      res.status(err.status || 500).json({
        error: err.message || 'Internal server error',
        timestamp: new Date().toISOString()
      });
    });
  }

  private setupEventHandlers(): void {
    // Session Manager events
    this.sessionManager.on('sessionCreated', (session) => {
      this.logger.info(`Session created: ${session.sessionId}`);
      this.persistence.saveSession(session);
    });

    this.sessionManager.on('sessionTerminated', (session) => {
      this.logger.info(`Session terminated: ${session.sessionId}`);
      this.persistence.deleteSession(session.userId);
    });

    // Resource Manager events
    this.resourceManager.on('resourceAlert', (alert) => {
      this.logger.warn('Resource alert:', alert);
      // Could implement auto-scaling or notifications here
    });

    this.resourceManager.on('scaleUp', (info) => {
      this.logger.info('Scale up requested:', info);
      // Implement scaling logic
    });

    this.resourceManager.on('metricsUpdated', (metrics) => {
      // Broadcast metrics to monitoring dashboard
      this.io.emit('metrics', metrics);
    });

    // Process events
    process.on('SIGTERM', () => this.shutdown());
    process.on('SIGINT', () => this.shutdown());
    process.on('uncaughtException', (error) => {
      this.logger.error('Uncaught exception:', error);
      this.shutdown();
    });
    process.on('unhandledRejection', (reason, promise) => {
      this.logger.error('Unhandled rejection', { promise, reason });
    });
  }

  private async ensureDirectories(): Promise<void> {
    const directories = [
      config.session.workspaceBasePath,
      config.persistence.persistencePath,
      config.logging.directory
    ];

    for (const dir of directories) {
      await fs.ensureDir(dir);
    }
  }

  async start(): Promise<void> {
    const port = config.server.port;
    const host = config.server.host;

    this.server.listen(port, host, () => {
      this.logger.info(`Session Manager Server running at http://${host}:${port}`);
      this.logger.info(`Socket.IO endpoint: ws://${host}:${port}`);
      this.logger.info(`Health check: http://${host}:${port}/health`);
      
      // Log configuration
      this.logger.info('Configuration:', {
        maxConcurrentSessions: config.resources.maxConcurrentSessions,
        claudeExecutable: config.session.claudeExecutablePath,
        claudeModel: config.claude.model,
        workspaceBasePath: config.session.workspaceBasePath
      });
    });

    // Restore previous sessions if needed
    await this.restoreSessions();
  }

  private async restoreSessions(): Promise<void> {
    try {
      const sessions = await this.persistence.getAllSessions();
      this.logger.info(`Found ${sessions.length} persisted sessions`);
      
      // Optionally restore active sessions
      // This depends on your requirements
    } catch (error) {
      this.logger.error('Failed to restore sessions:', error);
    }
  }

  private async shutdown(): Promise<void> {
    this.logger.info('Shutting down Session Manager Server...');

    try {
      // Close Socket.IO connections
      this.io.close();

      // Shutdown services
      await this.sessionManager.shutdown();
      await this.resourceManager.shutdown();
      await this.persistence.cleanup();

      // Close HTTP server
      this.server.close(() => {
        this.logger.info('Server closed');
        process.exit(0);
      });

      // Force exit after 10 seconds
      setTimeout(() => {
        this.logger.error('Forced shutdown after timeout');
        process.exit(1);
      }, 10000);
    } catch (error) {
      this.logger.error('Error during shutdown:', error);
      process.exit(1);
    }
  }
}

// Start the server
const server = new SessionManagerServer();
server.start().catch((error) => {
  console.error('Failed to start server:', error);
  process.exit(1);
});