# syntax=docker/dockerfile:1
# GAVEL — Forensic Delivery-to-Billing Reconciliation Platform
# Multi-stage production container build using Bun runtime & Next.js standalone output.

# ── Stage 1: Build Dependencies & Compile Standalone Output ─────────────────
FROM oven/bun:1.2-alpine AS builder
WORKDIR /app

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1

# Install dependencies with lockfile guarantee
COPY package.json bun.lock* ./
RUN bun install --frozen-lockfile

# Copy source trees
COPY . .

# Generate Prisma client for PostgreSQL runtime and compile Next.js standalone build
ENV DATABASE_URL="postgresql://ci:ci@localhost:5432/ci"
RUN bun scripts/generate.ts && bun run build

# ── Stage 2: Hardened Production Micro-Image ───────────────────────────────
FROM oven/bun:1.2-alpine AS runner
WORKDIR /app

# Security: non-root user
USER bun

ENV NODE_ENV=production
ENV PORT=3000
ENV HOSTNAME="0.0.0.0"
ENV NEXT_TELEMETRY_DISABLED=1

# Copy standalone distribution bundle
COPY --from=builder --chown=bun:bun /app/.next/standalone ./
COPY --from=builder --chown=bun:bun /app/.next/static ./.next/static
COPY --from=builder --chown=bun:bun /app/public ./public
COPY --from=builder --chown=bun:bun /app/prisma ./prisma
COPY --from=builder --chown=bun:bun /app/scripts ./scripts

EXPOSE 3000

# Health probe using Node/Bun fetch directly
HEALTHCHECK --interval=15s --timeout=5s --start-period=5s --retries=3 \
  CMD bun -e "fetch('http://localhost:3000/api/health').then(r => process.exit(r.ok ? 0 : 1))"

CMD ["bun", "server.js"]
