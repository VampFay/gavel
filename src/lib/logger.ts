import { AsyncLocalStorage } from 'node:async_hooks'

/**
 * Minimal structured logger.
 *
 * Provides:
 *   - JSON output in production (one line per entry, parseable by ELK/Datadog)
 *   - Human-friendly output in dev
 *   - AsyncLocalStorage-backed requestId propagation to prevent concurrency race conditions
 *   - Consistent shape across api/actor.ts and route catch blocks
 */

export interface LogFields {
  [key: string]: unknown
}

interface RequestLogContext {
  requestId: string | null
}

const logContextStorage = new AsyncLocalStorage<RequestLogContext>()

export function setRequestId(id: string | null) {
  logContextStorage.enterWith({ requestId: id })
}

export function runWithRequestId<T>(id: string | null, fn: () => T): T {
  return logContextStorage.run({ requestId: id }, fn)
}

export function getCurrentRequestId(): string | null {
  return logContextStorage.getStore()?.requestId ?? null
}

type Level = 'debug' | 'info' | 'warn' | 'error'

function emit(level: Level, msg: string, fields: LogFields = {}) {
  const isDev = process.env.NODE_ENV !== 'production'
  const currentRequestId = getCurrentRequestId()
  const entry = {
    level,
    msg,
    timestamp: new Date().toISOString(),
    requestId: currentRequestId,
    ...fields,
  }
  if (isDev) {
    // Human-friendly
    const line = `[${entry.timestamp}] ${level.toUpperCase()} ${msg}${
      Object.keys(fields).length ? ' ' + JSON.stringify(fields) : ''
    }`
    if (level === 'error') console.error(line)
    else if (level === 'warn') console.warn(line)
    // eslint-disable-next-line no-console
    else console.log(line)
  } else {
    // JSON for log aggregators
    if (level === 'error') console.error(JSON.stringify(entry))
    else if (level === 'warn') console.warn(JSON.stringify(entry))
    // eslint-disable-next-line no-console
    else console.log(JSON.stringify(entry))
  }
}

export const log = {
  debug: (msg: string, fields?: LogFields) => emit('debug', msg, fields),
  info: (msg: string, fields?: LogFields) => emit('info', msg, fields),
  warn: (msg: string, fields?: LogFields) => emit('warn', msg, fields),
  error: (msg: string, fields?: LogFields) => emit('error', msg, fields),
}
