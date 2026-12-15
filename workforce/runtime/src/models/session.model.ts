import { ChildProcess } from 'child_process';

export enum SessionStatus {
  INITIALIZING = 'initializing',
  ACTIVE = 'active',
  IDLE = 'idle',
  TERMINATING = 'terminating',
  TERMINATED = 'terminated'
}

export interface UserSession {
  userId: string;
  sessionId: string;
  orgId: string;
  projectName: string;
  workspace: string; // Full path: workspaceBasePath/orgId/projectName
  claudeSessionId?: string; // Claude CLI session ID for --resume
  activeProcess?: ChildProcess; // Currently running claude process (if any)
  createdAt: Date;
  lastActivity: Date;
  status: SessionStatus;
  metadata?: Record<string, any>;
  activeTaskId?: string;
}

export type TaskState = 'submitted' | 'working' | 'input-required' | 'completed' | 'failed' | 'canceled';

// Claude CLI stream-json event types
export interface ClaudeStreamEvent {
  type: 'system' | 'assistant' | 'tool' | 'result';
  subtype?: string;
  [key: string]: any;
}

export interface ClaudeSystemEvent extends ClaudeStreamEvent {
  type: 'system';
  subtype: 'init';
  cwd: string;
  session_id: string;
  tools?: string[];
}

export interface ClaudeAssistantEvent extends ClaudeStreamEvent {
  type: 'assistant';
  subtype: 'text' | 'tool_use';
  text?: string; // for subtype 'text'
  id?: string; // for subtype 'tool_use'
  name?: string; // tool name
  input?: Record<string, any>; // tool args
}

export interface ClaudeToolEvent extends ClaudeStreamEvent {
  type: 'tool';
  subtype: 'result';
  tool_use_id: string;
  content: string;
}

export interface ClaudeResultEvent extends ClaudeStreamEvent {
  type: 'result';
  subtype: 'success' | 'error';
  cost_usd?: number;
  duration_ms?: number;
  duration_api_ms?: number;
  is_error: boolean;
  num_turns?: number;
  session_id?: string;
}

export interface SessionConfig {
  maxIdleTime: number;
  maxSessionDuration: number;
  workspaceBasePath: string;
  claudeExecutablePath: string;
}

export interface SessionRequest {
  userId: string;
  orgId: string;
  projectName: string;
  priority?: number;
  metadata?: Record<string, any>;
}

export interface SessionMetrics {
  totalSessions: number;
  activeSessions: number;
  idleSessions: number;
  queuedRequests: number;
  averageResponseTime: number;
  memoryUsage: number;
  cpuUsage: number;
}