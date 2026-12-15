import PQueue from 'p-queue';
import { EventEmitter } from 'events';
import { SessionRequest, SessionMetrics } from '../models/session.model.js';
import { SessionManager } from './session-manager.service.js';
import { Logger } from '../utils/logger.js';
import * as os from 'os';

export interface ResourceLimits {
  maxConcurrentSessions: number;
  maxQueueSize: number;
  maxMemoryUsagePercent: number;
  maxCpuUsagePercent: number;
  sessionTimeoutMs: number;
  queueTimeoutMs: number;
}

export class ResourceManager extends EventEmitter {
  private sessionManager: SessionManager;
  private queue: PQueue;
  private logger: Logger;
  private limits: ResourceLimits;
  private metrics: SessionMetrics;
  private monitoringInterval?: NodeJS.Timeout;
  private pendingRequests: Map<string, SessionRequest> = new Map();

  constructor(sessionManager: SessionManager, limits: ResourceLimits) {
    super();
    this.sessionManager = sessionManager;
    this.limits = limits;
    this.logger = new Logger('ResourceManager');
    
    // Initialize queue with concurrency limit
    this.queue = new PQueue({
      concurrency: limits.maxConcurrentSessions,
      timeout: limits.queueTimeoutMs,
      throwOnTimeout: true
    });

    this.metrics = {
      totalSessions: 0,
      activeSessions: 0,
      idleSessions: 0,
      queuedRequests: 0,
      averageResponseTime: 0,
      memoryUsage: 0,
      cpuUsage: 0
    };

    this.startMonitoring();
  }

  async requestSession(request: SessionRequest): Promise<any> {
    const requestId = `${request.userId}-${Date.now()}`;
    
    // Check if we're at capacity
    if (this.queue.size >= this.limits.maxQueueSize) {
      throw new Error('Session queue is full. Please try again later.');
    }

    // Check system resources
    const canAllocate = await this.checkResourceAvailability();
    if (!canAllocate) {
      throw new Error('Insufficient system resources available');
    }

    this.pendingRequests.set(requestId, request);
    this.metrics.queuedRequests = this.queue.size;

    try {
      const startTime = Date.now();
      
      // Add to queue with priority
      const session = await this.queue.add(
        async () => {
          // Double-check resources before creating session
          const stillAvailable = await this.checkResourceAvailability();
          if (!stillAvailable) {
            throw new Error('Resources became unavailable while in queue');
          }

          return await this.sessionManager.createSession(
            request.userId,
            request.orgId,
            request.projectName,
            request.metadata
          );
        },
        { priority: request.priority || 0 }
      );

      // Update metrics
      const responseTime = Date.now() - startTime;
      this.updateAverageResponseTime(responseTime);
      
      this.pendingRequests.delete(requestId);
      this.metrics.queuedRequests = this.queue.size;
      
      return session;
    } catch (error) {
      this.pendingRequests.delete(requestId);
      this.metrics.queuedRequests = this.queue.size;
      
      if (error instanceof Error && error.name === 'TimeoutError') {
        throw new Error('Session request timed out in queue');
      }
      
      throw error;
    }
  }

  private async checkResourceAvailability(): Promise<boolean> {
    const memUsage = this.getMemoryUsagePercent();
    const cpuUsage = await this.getCpuUsagePercent();
    
    this.metrics.memoryUsage = memUsage;
    this.metrics.cpuUsage = cpuUsage;

    if (memUsage > this.limits.maxMemoryUsagePercent) {
      this.logger.warn(`Memory usage too high: ${memUsage}%`);
      this.emit('resourceAlert', { type: 'memory', usage: memUsage });
      return false;
    }

    if (cpuUsage > this.limits.maxCpuUsagePercent) {
      this.logger.warn(`CPU usage too high: ${cpuUsage}%`);
      this.emit('resourceAlert', { type: 'cpu', usage: cpuUsage });
      return false;
    }

    return true;
  }

  private getMemoryUsagePercent(): number {
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = totalMem - freeMem;
    return Math.round((usedMem / totalMem) * 100);
  }

  private async getCpuUsagePercent(): Promise<number> {
    const startUsage = process.cpuUsage();
    const startTime = Date.now();
    
    await new Promise(resolve => setTimeout(resolve, 100));
    
    const endUsage = process.cpuUsage(startUsage);
    const endTime = Date.now();
    
    const userPercent = (endUsage.user / 1000) / (endTime - startTime) * 100;
    const systemPercent = (endUsage.system / 1000) / (endTime - startTime) * 100;
    
    return Math.round(userPercent + systemPercent);
  }

  private updateAverageResponseTime(newTime: number): void {
    const alpha = 0.1; // Exponential moving average factor
    this.metrics.averageResponseTime = 
      alpha * newTime + (1 - alpha) * this.metrics.averageResponseTime;
  }

  private startMonitoring(): void {
    this.monitoringInterval = setInterval(async () => {
      await this.updateMetrics();
      this.checkHealthAndScale();
    }, 10000); // Check every 10 seconds
  }

  private async updateMetrics(): Promise<void> {
    const sessionMetrics = this.sessionManager.getMetrics();
    
    this.metrics = {
      ...this.metrics,
      totalSessions: sessionMetrics.totalSessions,
      activeSessions: sessionMetrics.activeSessions,
      idleSessions: sessionMetrics.idleSessions,
      queuedRequests: this.queue.size,
      memoryUsage: this.getMemoryUsagePercent(),
      cpuUsage: await this.getCpuUsagePercent()
    };

    this.emit('metricsUpdated', this.metrics);
  }

  private checkHealthAndScale(): void {
    // Auto-scaling logic
    const utilizationRate = this.metrics.activeSessions / this.limits.maxConcurrentSessions;
    
    if (utilizationRate > 0.8) {
      this.logger.warn(`High utilization: ${utilizationRate * 100}%`);
      this.emit('scaleUp', { currentSessions: this.metrics.activeSessions });
    } else if (utilizationRate < 0.2 && this.metrics.activeSessions > 1) {
      this.emit('scaleDown', { currentSessions: this.metrics.activeSessions });
    }

    // Health checks
    if (this.metrics.averageResponseTime > this.limits.sessionTimeoutMs * 0.8) {
      this.logger.warn(`Response times approaching timeout: ${this.metrics.averageResponseTime}ms`);
      this.emit('performanceWarning', { 
        averageResponseTime: this.metrics.averageResponseTime 
      });
    }
  }

  async adjustLimits(newLimits: Partial<ResourceLimits>): Promise<void> {
    this.limits = { ...this.limits, ...newLimits };
    
    if (newLimits.maxConcurrentSessions !== undefined) {
      this.queue.concurrency = newLimits.maxConcurrentSessions;
    }
    
    this.logger.info('Resource limits adjusted:', this.limits);
  }

  getMetrics(): SessionMetrics {
    return { ...this.metrics };
  }

  getQueueStatus(): {
    size: number;
    pending: number;
    isPaused: boolean;
  } {
    return {
      size: this.queue.size,
      pending: this.queue.pending,
      isPaused: this.queue.isPaused
    };
  }

  async pauseQueue(): Promise<void> {
    this.queue.pause();
    this.logger.info('Queue paused');
    this.emit('queuePaused');
  }

  async resumeQueue(): Promise<void> {
    this.queue.start();
    this.logger.info('Queue resumed');
    this.emit('queueResumed');
  }

  async shutdown(): Promise<void> {
    this.logger.info('Shutting down ResourceManager');
    
    if (this.monitoringInterval) {
      clearInterval(this.monitoringInterval);
    }

    // Clear the queue
    this.queue.clear();
    
    // Wait for pending operations
    await this.queue.onIdle();
    
    this.logger.info('ResourceManager shutdown complete');
  }
}