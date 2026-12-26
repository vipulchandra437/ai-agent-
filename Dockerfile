# Dockerfile for To-Do Agent
# ----------------------------------------------
# Multi-stage build for small final image.
# - Node deps installed in builder stage.
# - Runtime only copies production files.
# ----------------------------------------------

# ---------- Builder stage ----------
FROM node:24-alpine AS builder

# Create app directory
WORKDIR /app

# Install package deps first (docker cache layer)
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev 2>/dev/null || npm install --production 2>/dev/null

# Copy source code
COPY . .

# ---------- Runtime stage ----------
FROM node:24-alpine

# Create app directory
WORKDIR /app

# Install minimal deps for running node + puppeteer/chrome if needed
RUN apk add --no-cache \
    dumb-init \
    bash \
    && addgroup -S appgroup && adduser -S appuser -G appgroup

# Copy built app from builder
COPY --from=builder /app /app

# Set ownership
RUN chown -R appuser:appgroup /app

# Switch to non-root user
USER appuser

# Expose the server port
EXPOSE 3000

# Use dumb-init as entrypoint for signal handling
ENTRYPOINT ["dumb-init", "--"]

# Start the server
CMD ["node", "server.js"]