# Workforce employee runtime — forked from session-manager.
# claude (brain, subscription auth) + the AppMint chat channel.
FROM node:20-slim

# git: claude uses it for repo-aware work. ca-certs: HTTPS + chat socket.
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/*

# The claude CLI — the same agent loop vibe-studio/session-manager run.
RUN npm install -g @anthropic-ai/claude-code

WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install
COPY . .
RUN npm run build

# Per-conversation workspaces + persistence live here. Mount a volume in
# production if employee memory must survive restarts.
RUN mkdir -p /data && chown -R node:node /data /app

# Run as the non-root `node` user. claude refuses --dangerously-skip-permissions
# under root/sudo for safety — session-manager runs as a normal user (imzee) for
# the same reason. HOME must resolve so ~/.claude/.credentials.json is writable.
ENV NODE_ENV=production HOME=/home/node
USER node
CMD ["node", "dist/employee.js"]
