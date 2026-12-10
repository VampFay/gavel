# Security Policy

## Reporting a Vulnerability

Please report security vulnerabilities privately using GitHub Security Advisories:

- **Private Advisory**: https://github.com/VampFay/gavel/security/advisories/new

Please do **not** open public GitHub issues or pull requests for undisclosed security vulnerabilities. Include steps to reproduce, affected files or routes, and any suggested remediation if known.

## Security Architecture

GAVEL is designed with defense-in-depth across tenant boundaries, stored connector credentials, server-side fetching, and session management.

### 1. Multi-Tenant Row Isolation (`AsyncLocalStorage` + PostgreSQL RLS)

- **Application-layer scoping (`src/lib/tenant-context.ts`, `src/lib/db.ts`)**: Request handlers run inside a per-request `AsyncLocalStorage` context (`runWithTenant`). A Prisma client extension scopes reads and stamps writes across all 21 tenant-scoped models (`Client`, `Contract`, `ChangeOrder`, `LineItem`, `Milestone`, `Exclusion`, `Project`, `Ticket`, `CodeActivity`, `TimeEntry`, `Invoice`, `InvoiceLine`, `Payment`, `Finding`, `FindingEvidence`, `MonitoredProject`, `WeeklyDriftSnapshot`, `Alert`, `ConnectorSource`, `SyncJob`, `AuditLog`).
- **Fail-closed semantics**: Calling a scoped query with a `null` tenant context throws `TenantContextError`. Unique-keyed reads (`findUnique`, `findUniqueOrThrow`) enforce `tenantId` checks post-fetch and mask cross-tenant IDs as not found. Explicit `runUnscoped()` access is isolated to CLI, bootstrap, and seed paths.
- **Database-layer Row-Level Security (`prisma/migrations/0002_rls_tenant_isolation/migration.sql`, `0003_syncjob_queue/migration.sql`)**: In PostgreSQL, every tenant table enables RLS with a `tenant_isolation` policy for the unprivileged `gavel_app` runtime role, bound to the transaction-local `app.current_tenant_id` GUC (`SET LOCAL`). Unset GUCs resolve to zero rows. Schema migrations and maintenance tasks run separately under `OWNER_DATABASE_URL` (`gavel_owner`).

### 2. AES-256-GCM Connector Credential Sealing

- **Encrypted at rest (`src/lib/connectors/crypto.ts`)**: Saved GitHub and Jira connector tokens are sealed using `aes-256-gcm` with a fresh 12-byte random IV and GCM authentication tag before persistence, and are write-only in API responses.
- **Key derivation & production enforcement**: Keys are derived via `scryptSync` from `GAVEL_CONNECTOR_SECRET` (with fallback to `GAVEL_JWT_SECRET`) and live only in process memory. In production (`NODE_ENV === 'production'`), missing or short (`< 32` characters) secrets fail loudly rather than falling back.
- **Zero-downtime rotation**: Versioned envelopes (`enc:k<N>:<iv>:<tag>:<ct>`) support rolling key rotation alongside legacy `enc:v1:` envelopes via `GAVEL_CONNECTOR_SECRET_PREVIOUS`, `GAVEL_CONNECTOR_KEY_VERSION`, and `bun run crypto:rotate`.

### 3. SSRF-Guarded Direct Contract Fetch

- **Strict URL and IP validation (`src/lib/sources/fetch-remote.ts`, `src/lib/net/ip.ts`)**: Remote contract fetching (`POST /api/sources/fetch`) allows `https://` URLs only and rejects IPv4/IPv6 private, loopback, link-local (`169.254.0.0/16`), CGNAT (`100.64.0.0/10`), benchmarking (`198.18.0.0/15`), multicast/reserved, and IPv4-mapped IPv6 addresses.
- **DNS-pinned transport (`src/lib/net/pinned-fetch.ts`)**: Hostnames are resolved once (`dns.lookup` with `{ all: true }`), every returned record is validated against `isPrivateAddress`, and the HTTP/HTTPS request dials the validated IP directly while preserving the original `Host` header and TLS SNI (`servername`) — closing DNS-rebinding TOCTOU windows.
- **Bounded response handling**: Redirects are handled manually (max 3 hops, re-validated at every hop), with a 20-second timeout, 2 MB response cap, and text-only content-type enforcement.

### 4. Authentication, Revocation, and Auditability

- **Cookies & CSRF posture (`src/lib/auth-cookie.ts`)**: Auth tokens (`gavel_token`) are issued in `httpOnly`, `SameSite=Strict`, `Secure` (in production) cookies; mutations accept JSON bodies with no CORS headers.
- **Instant revocation & rate limiting**: Disabling a user or incrementing `User.tokenEpoch` invalidates active sessions on the next request. Login, ingest, and sync endpoints enforce fixed-window rate limits (database-backed in production), and state-changing actions record immutable `AuditLog` entries.

## Deployment Hardening Notes

- Set strong (`>= 32` chars), distinct values for `GAVEL_JWT_SECRET` and `GAVEL_CONNECTOR_SECRET` in production.
- Keep `NEXT_PUBLIC_ENABLE_RESEED=false` and `GAVEL_AUTO_SEED_DEMO=false` in production (`NODE_ENV=production` already disables seeding routes and demo auto-seeding).
- Run the web application with the least-privilege `gavel_app` PostgreSQL role (`DATABASE_URL`) and reserve `OWNER_DATABASE_URL` strictly for migrations and administrative CLI tasks.
