import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  sendEmail,
  sendInviteEmail,
  sendPasswordResetEmail,
  sendFindingAlertEmail,
} from '../../src/lib/email'
import { __resetEnvCacheForTests } from '../../src/lib/env'

describe('transactional email service', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    vi.restoreAllMocks()
    process.env = { ...originalEnv }
    delete process.env.RESEND_API_KEY
    delete process.env.EMAIL_FROM
    __resetEnvCacheForTests()
  })

  afterEach(() => {
    process.env = originalEnv
    __resetEnvCacheForTests()
  })

  describe('sendEmail provider selection & execution', () => {
    it('uses console provider fallback when RESEND_API_KEY is unset', async () => {
      const result = await sendEmail({
        to: 'operator@client.com',
        subject: 'Audit Complete',
        html: '<p>Reconciliation done.</p>',
        text: 'Reconciliation done.',
      })

      expect(result.ok).toBe(true)
      expect(result.provider).toBe('console')
      expect(result.messageId).toMatch(/^dev-\d+$/)
    })

    it('sends via Resend HTTP API when RESEND_API_KEY is configured', async () => {
      process.env.RESEND_API_KEY = 're_test_secret_12345'
      process.env.EMAIL_FROM = 'Recon Alert <alerts@myfirm.io>'
      __resetEnvCacheForTests()

      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ id: 'resend-msg-999' }),
      })
      vi.stubGlobal('fetch', fetchMock)

      const result = await sendEmail({
        to: 'cfo@client.com',
        subject: 'Overbilling Alert',
        html: '<p>Overbill detected</p>',
        text: 'Overbill detected',
      })

      expect(result.ok).toBe(true)
      expect(result.provider).toBe('resend')
      expect(result.messageId).toBe('resend-msg-999')

      expect(fetchMock).toHaveBeenCalledTimes(1)
      const [url, reqOpts] = fetchMock.mock.calls[0] as [string, RequestInit]
      expect(url).toBe('https://api.resend.com/emails')
      expect(reqOpts.method).toBe('POST')
      expect(reqOpts.headers).toMatchObject({
        Authorization: 'Bearer re_test_secret_12345',
        'Content-Type': 'application/json',
      })

      const body = JSON.parse(reqOpts.body as string)
      expect(body.from).toBe('Recon Alert <alerts@myfirm.io>')
      expect(body.to).toEqual(['cfo@client.com'])
      expect(body.subject).toBe('Overbilling Alert')
      expect(body.html).toBe('<p>Overbill detected</p>')
      expect(body.text).toBe('Overbill detected')
    })

    it('handles Resend API HTTP error responses cleanly', async () => {
      process.env.RESEND_API_KEY = 're_bad_key'
      __resetEnvCacheForTests()

      const fetchMock = vi.fn().mockResolvedValue({
        ok: false,
        status: 403,
        text: async () => 'Domain not verified',
      })
      vi.stubGlobal('fetch', fetchMock)

      const result = await sendEmail({
        to: 'user@example.com',
        subject: 'Test',
        html: '<p>Hi</p>',
      })

      expect(result.ok).toBe(false)
      expect(result.provider).toBe('resend')
      expect(result.error).toContain('Resend HTTP 403: Domain not verified')
    })

    it('handles fetch network exceptions without uncaught rejection', async () => {
      process.env.RESEND_API_KEY = 're_test_key'
      __resetEnvCacheForTests()

      const fetchMock = vi.fn().mockRejectedValue(new Error('Connection timed out'))
      vi.stubGlobal('fetch', fetchMock)

      const result = await sendEmail({
        to: 'user@example.com',
        subject: 'Test',
        html: '<p>Hi</p>',
      })

      expect(result.ok).toBe(false)
      expect(result.provider).toBe('resend')
      expect(result.error).toBe('Connection timed out')
    })
  })

  describe('template helpers', () => {
    it('sendInviteEmail renders proper invitation content and fallback link', async () => {
      let sentPayload: { to: string; subject: string; html: string; text?: string } | null = null

      process.env.RESEND_API_KEY = 're_dummy'
      __resetEnvCacheForTests()
      vi.stubGlobal('fetch', vi.fn().mockImplementation((_url, init) => {
        sentPayload = JSON.parse(init.body as string)
        return Promise.resolve({
          ok: true,
          json: async () => ({ id: 'invite-id-1' }),
        })
      }))

      const res = await sendInviteEmail({
        to: 'analyst@firm.com',
        inviteUrl: 'https://app.gavel.audit/invite/tok_xyz',
        tenantName: 'Acme Advisory',
        role: 'forensic_analyst',
        inviterName: 'Sarah Managing Director',
      })

      expect(res.ok).toBe(true)
      expect(sentPayload).not.toBeNull()
      if (!sentPayload) throw new Error('expected sentPayload')
      const payload = sentPayload as { to: string; subject: string; html: string; text?: string }
      expect(payload.subject).toBe('Invitation to join GAVEL (Acme Advisory)')
      expect(payload.html).toContain('Sarah Managing Director has invited you')
      expect(payload.html).toContain('Acme Advisory')
      expect(payload.html).toContain('FORENSIC_ANALYST')
      expect(payload.html).toContain('https://app.gavel.audit/invite/tok_xyz')
      expect(payload.html).toContain('valid for 72 hours')
      expect(payload.text).toContain('valid for 72 hours')
    })

    it('sendPasswordResetEmail renders security expiration and action link', async () => {
      let sentPayload: { to: string; subject: string; html: string; text?: string } | null = null

      process.env.RESEND_API_KEY = 're_dummy'
      __resetEnvCacheForTests()
      vi.stubGlobal('fetch', vi.fn().mockImplementation((_url, init) => {
        sentPayload = JSON.parse(init.body as string)
        return Promise.resolve({
          ok: true,
          json: async () => ({ id: 'reset-id-1' }),
        })
      }))

      const res = await sendPasswordResetEmail({
        to: 'lead@firm.com',
        resetUrl: 'https://app.gavel.audit/reset?token=tok_pwd',
      })

      expect(res.ok).toBe(true)
      if (!sentPayload) throw new Error('expected sentPayload')
      const payload = sentPayload as { to: string; subject: string; html: string; text?: string }
      expect(payload.subject).toBe('Reset your GAVEL password')
      expect(payload.html).toContain('https://app.gavel.audit/reset?token=tok_pwd')
      expect(payload.html).toContain('expires in 24 hours')
      expect(payload.text).toContain('expires in 24 hours')
    })

    it('sendFindingAlertEmail formats monetary amounts and links finding', async () => {
      let sentPayload: { to: string; subject: string; html: string; text?: string } | null = null

      process.env.RESEND_API_KEY = 're_dummy'
      __resetEnvCacheForTests()
      vi.stubGlobal('fetch', vi.fn().mockImplementation((_url, init) => {
        sentPayload = JSON.parse(init.body as string)
        return Promise.resolve({
          ok: true,
          json: async () => ({ id: 'finding-id-1' }),
        })
      }))

      const res = await sendFindingAlertEmail({
        to: 'partner@firm.com',
        clientName: 'Global Bank Inc',
        findingTitle: 'Ghost Resource in Billing Register',
        impactAmount: 185000,
        currency: 'USD',
        findingUrl: 'https://app.gavel.audit/findings/f_123',
      })

      expect(res.ok).toBe(true)
      if (!sentPayload) throw new Error('expected sentPayload')
      const payload = sentPayload as { to: string; subject: string; html: string; text?: string }
      expect(payload.subject).toContain('[GAVEL Alert] High-impact finding for Global Bank Inc')
      expect(payload.subject).toContain('USD')
      expect(payload.html).toContain('Global Bank Inc')
      expect(payload.html).toContain('Ghost Resource in Billing Register')
      expect(payload.html).toContain('185,000')
      expect(payload.html).toContain('https://app.gavel.audit/findings/f_123')
      expect(payload.text).toContain('USD 185,000')
    })

    it('HTML-escapes interpolated user/tenant/client/finding fields and rejects javascript: URLs', async () => {
      let sentPayload: { html: string } | null = null
      process.env.RESEND_API_KEY = 're_dummy'
      __resetEnvCacheForTests()
      vi.stubGlobal('fetch', vi.fn().mockImplementation((_url, init) => {
        sentPayload = JSON.parse(init.body as string)
        return Promise.resolve({
          ok: true,
          json: async () => ({ id: 'esc-1' }),
        })
      }))

      await sendInviteEmail({
        to: 'a@b.com',
        inviteUrl: 'javascript:alert(1)',
        tenantName: '<script>alert("t")</script>',
        role: 'admin<img src=x onerror=1>',
        inviterName: 'Eve & "Co"',
      })
      const inviteHtml = (sentPayload as { html: string } | null)?.html ?? ''
      expect(inviteHtml).not.toContain('<script>')
      expect(inviteHtml).not.toContain('href="javascript:')
      expect(inviteHtml).toContain('&lt;script&gt;alert(&quot;t&quot;)&lt;/script&gt;')
      expect(inviteHtml).toContain('Eve &amp; &quot;Co&quot;')
      expect(inviteHtml).toContain('href="#"')

      await sendFindingAlertEmail({
        to: 'a@b.com',
        clientName: '<b>Acme</b>',
        findingTitle: 'Overbill <script>x</script>',
        impactAmount: 1000,
        currency: 'USD',
        findingUrl: 'https://app.gavel.audit/f?a=1&b=2',
      })
      const alertHtml = (sentPayload as { html: string } | null)?.html ?? ''
      expect(alertHtml).not.toContain('<script>')
      expect(alertHtml).toContain('&lt;b&gt;Acme&lt;/b&gt;')
      expect(alertHtml).toContain('Overbill &lt;script&gt;x&lt;/script&gt;')
      expect(alertHtml).toContain('https://app.gavel.audit/f?a=1&amp;b=2')
    })
  })
})
