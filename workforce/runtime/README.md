# Session Manager for Gemini CLI Integration

A robust session-based manager for multi-user Gemini CLI integration, providing isolated environments, resource management, and persistent sessions.

## Features

- **Multi-User Sessions**: Each user gets an isolated Gemini CLI instance
- **Resource Management**: Automatic resource allocation and limits
- **Session Persistence**: Redis or file-based session storage
- **Socket.IO Bridge**: Real-time communication between web UI and Gemini
- **Auto-scaling**: Dynamic resource allocation based on load
- **Health Monitoring**: Built-in metrics and health checks

## Architecture

```
Web UI (Chat Client) <-> Socket.IO <-> Session Manager <-> Gemini CLI Instances
```

## Installation

1. Clone the repository and navigate to the session-manager directory:
```bash
cd session-manager
```

2. Install dependencies:
```bash
npm install
```

3. Create environment configuration:
```bash
cp .env.example .env
```

4. Edit `.env` to match your setup

5. Build the TypeScript code:
```bash
npm run build
```

## Configuration

Key configuration options in `.env`:

- `SESSION_MANAGER_PORT`: Server port (default: 5600)
- `MAX_CONCURRENT_SESSIONS`: Maximum simultaneous Gemini instances
- `GEMINI_EXECUTABLE_PATH`: Path to Gemini CLI executable
- `REDIS_URL`: Redis connection URL (optional)
- `WORKSPACE_BASE_PATH`: Directory for user workspaces

## Usage

### Start the Server

Development mode:
```bash
npm run dev
```

Production mode:
```bash
npm run build
npm start
```

### Connect from Chat Client

Update your chat client to connect to the session manager:

```javascript
const socket = io('http://localhost:5600', {
  auth: {
    userId: 'unique-user-id'
  }
});

// Send AI request
socket.emit('ai_request', {
  content: 'Generate a React component',
  metadata: { project: 'my-app' }
});

// Listen for responses
socket.on('ai_response', (data) => {
  console.log('AI Response:', data);
});

socket.on('ai_stream_chunk', (data) => {
  console.log('Streaming chunk:', data);
});
```

## API Endpoints

### REST API

- `POST /api/sessions` - Create a new session
- `GET /api/sessions/:userId` - Get session info
- `DELETE /api/sessions/:sessionId` - Terminate session
- `GET /api/metrics` - Get system metrics
- `GET /health` - Health check

### Socket.IO Events

#### Client to Server:
- `ai_request` - Send AI prompt to Gemini
- `tool_request` - Execute specific tool
- `stream_abort` - Cancel streaming response
- `session_info` - Get session information

#### Server to Client:
- `ai_response` - Complete AI response
- `ai_stream_start` - Streaming started
- `ai_stream_chunk` - Streaming data chunk
- `ai_stream_end` - Streaming completed
- `ai_error` - Error occurred
- `session_created` - New session created

## Session Lifecycle

1. **Creation**: User connects -> Session allocated -> Gemini process spawned
2. **Active**: User sends requests -> Gemini processes -> Responses streamed back
3. **Idle**: No activity detected -> Session marked idle
4. **Termination**: Timeout/disconnect -> Process killed -> Resources freed

## Resource Management

The system automatically manages resources:

- Port allocation from configured range
- Memory and CPU usage monitoring
- Queue management for high load
- Automatic cleanup of idle sessions
- Process pool with configurable limits

## Persistence

Sessions can be persisted using:

1. **Redis** (recommended for production)
   - Fast access
   - Distributed support
   - TTL support

2. **File System** (fallback)
   - JSON file storage
   - Automatic cleanup
   - No external dependencies

## Monitoring

Built-in monitoring provides:

- Active/idle session counts
- Memory and CPU usage
- Queue statistics
- Average response times
- Connection counts

Access metrics at: `http://localhost:5600/api/metrics`

## Security Considerations

- User isolation via separate processes
- Workspace sandboxing
- Resource limits per session
- Authentication via Socket.IO
- CORS configuration

## Troubleshooting

### Common Issues

1. **Port conflicts**: Ensure port ranges don't overlap with other services
2. **Memory issues**: Adjust `MAX_CONCURRENT_SESSIONS` based on available RAM
3. **Gemini not starting**: Check `GEMINI_EXECUTABLE_PATH` is correct
4. **Redis connection**: Verify Redis is running if configured

### Logs

Check logs in the configured directory (default: `./logs`)

## Development

### Project Structure

```
session-manager/
├── src/
│   ├── config/         # Configuration
│   ├── models/         # Data models
│   ├── services/       # Core services
│   ├── routes/         # API routes
│   ├── utils/          # Utilities
│   └── index.ts        # Entry point
├── dist/               # Compiled output
├── logs/               # Log files
├── workspaces/         # User workspaces
└── data/               # Persistent data
```

### Testing

```bash
npm test
```

## License

MIT