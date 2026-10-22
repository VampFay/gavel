import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  log,
  runWithRequestId,
  setRequestId,
  getCurrentRequestId,
} from '../../src/lib/logger'

describe('logger and request context', () => {
  const originalEnv = process.env.NODE_ENV

  beforeEach(() => {
    vi.restoreAllMocks()
  })

  afterEach(() => {
    process.env.NODE_ENV = originalEnv
  })

  describe('requestId context tracking via AsyncLocalStorage', () => {
    it('returns null when outside of any request context', () => {
      expect(getCurrentRequestId()).toBeNull()
    })

    it('propagates requestId inside runWithRequestId synchronously', () => {
      const result = runWithRequestId('req-123', () => {
        expect(getCurrentRequestId()).toBe('req-123')
        return 42
      })
      expect(result).toBe(42)
      expect(getCurrentRequestId()).toBeNull()
    })

    it('propagates requestId across async ticks and promises', async () => {
      await runWithRequestId('req-async-999', async () => {
        expect(getCurrentRequestId()).toBe('req-async-999')
        await new Promise((r) => setTimeout(r, 10))
        expect(getCurrentRequestId()).toBe('req-async-999')
        await Promise.resolve()
        expect(getCurrentRequestId()).toBe('req-async-999')
      })
      expect(getCurrentRequestId()).toBeNull()
    })

    it('maintains isolation across concurrent async runs without crosstalk', async () => {
      const runBranch = async (id: string, delayMs: number) => {
        return runWithRequestId(id, async () => {
          expect(getCurrentRequestId()).toBe(id)
          await new Promise((r) => setTimeout(r, delayMs))
          expect(getCurrentRequestId()).toBe(id)
          return getCurrentRequestId()
        })
      }

      const [res1, res2, res3] = await Promise.all([
        runBranch('alpha', 25),
        runBranch('beta', 10),
        runBranch('gamma', 15),
      ])

      expect(res1).toBe('alpha')
      expect(res2).toBe('beta')
      expect(res3).toBe('gamma')
      expect(getCurrentRequestId()).toBeNull()
    })

    it('supports nested contexts and restores outer context on exit', () => {
      runWithRequestId('outer', () => {
        expect(getCurrentRequestId()).toBe('outer')
        runWithRequestId('inner', () => {
          expect(getCurrentRequestId()).toBe('inner')
        })
        expect(getCurrentRequestId()).toBe('outer')
      })
      expect(getCurrentRequestId()).toBeNull()
    })

    it('handles thrown errors inside callback without leaking state', () => {
      expect(() => {
        runWithRequestId('faulty-req', () => {
          expect(getCurrentRequestId()).toBe('faulty-req')
          throw new Error('boom')
        })
      }).toThrow('boom')

      expect(getCurrentRequestId()).toBeNull()
    })

    it('setRequestId updates the store for the current execution context', () => {
      runWithRequestId('initial', () => {
        expect(getCurrentRequestId()).toBe('initial')
        setRequestId('updated')
        expect(getCurrentRequestId()).toBe('updated')
      })
    })
  })

  describe('log output emission', () => {
    it('emits formatted log messages including requestId in dev mode', () => {
      process.env.NODE_ENV = 'development'
      const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
      const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

      runWithRequestId('test-dev-req', () => {
        log.info('System initialized', { tenant: 'test-org' })
        log.warn('Disk nearing threshold', { usage: '92%' })
        log.error('Failed to connect to gateway', { code: 504 })
      })

      expect(consoleLogSpy).toHaveBeenCalled()
      expect(consoleWarnSpy).toHaveBeenCalled()
      expect(consoleErrorSpy).toHaveBeenCalled()

      const infoCall = consoleLogSpy.mock.calls[0]?.[0] as string
      expect(infoCall).toContain('INFO System initialized')
      expect(infoCall).toContain('"tenant":"test-org"')

      const warnCall = consoleWarnSpy.mock.calls[0]?.[0] as string
      expect(warnCall).toContain('WARN Disk nearing threshold')

      const errorCall = consoleErrorSpy.mock.calls[0]?.[0] as string
      expect(errorCall).toContain('ERROR Failed to connect to gateway')
    })

    it('emits valid JSON log lines in production mode', () => {
      process.env.NODE_ENV = 'production'
      const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

      runWithRequestId('prod-req-123', () => {
        log.info('API request handled', { status: 200, durationMs: 14 })
        log.error('Unhandled exception', { stack: '...' })
      })

      expect(consoleLogSpy).toHaveBeenCalled()
      const logLine = consoleLogSpy.mock.calls[0]?.[0] as string
      const parsedInfo = JSON.parse(logLine)
      expect(parsedInfo.level).toBe('info')
      expect(parsedInfo.msg).toBe('API request handled')
      expect(parsedInfo.requestId).toBe('prod-req-123')
      expect(parsedInfo.status).toBe(200)
      expect(parsedInfo.timestamp).toBeDefined()

      const errLine = consoleErrorSpy.mock.calls[0]?.[0] as string
      const parsedErr = JSON.parse(errLine)
      expect(parsedErr.level).toBe('error')
      expect(parsedErr.requestId).toBe('prod-req-123')
    })
  })
})
