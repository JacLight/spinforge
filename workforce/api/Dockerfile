FROM node:20-alpine
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install --omit=dev || npm install --production
COPY . .
EXPOSE 8095
CMD ["node", "server.js"]
