import { getEnv } from './env'
import { log } from './logger'

export interface EmailOptions {
  to: string
  subject: string
  html: string
  text?: string
}

export interface EmailDeliveryResult {
  ok: boolean
  provider: 'resend' | 'smtp' | 'console'
  messageId?: string
  error?: string
}

/**
 * Send a transactional email using configured provider:
 * 1. Resend API (if RESEND_API_KEY is present)
 * 2. Console fallback (outside production or if unconfigured, logs the email and link safely)
 */
export async function sendEmail(opts: EmailOptions): Promise<EmailDeliveryResult> {
  const env = getEnv()
  const from = env.EMAIL_FROM || 'GAVEL Forensic Reconciliation <notifications@gavel.audit>'

  // Provider 1: Resend HTTP API
  if (env.RESEND_API_KEY) {
    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.RESEND_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from,
          to: [opts.to],
          subject: opts.subject,
          html: opts.html,
          text: opts.text,
        }),
      })

      if (!res.ok) {
        const errBody = await res.text()
        log.error('Resend delivery failed', { status: res.status, body: errBody })
        return { ok: false, provider: 'resend', error: `Resend HTTP ${res.status}: ${errBody}` }
      }

      const data = (await res.json()) as { id: string }
      log.info('Transactional email sent via Resend', { to: opts.to, subject: opts.subject, id: data.id })
      return { ok: true, provider: 'resend', messageId: data.id }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err)
      log.error('Resend network error', { error: errMsg })
      return { ok: false, provider: 'resend', error: errMsg }
    }
  }

  // Fallback: development / sandbox logging
  log.info(`[EMAIL] To: ${opts.to} | Subject: "${opts.subject}"`, {
    to: opts.to,
    subject: opts.subject,
  })

  // In development, also output a clean notice for easier testing
  if (env.NODE_ENV !== 'production') {
    // eslint-disable-next-line no-console
    console.log(`\n✉️  [TRANSACTIONAL EMAIL - DEV SINK]`)
    // eslint-disable-next-line no-console
    console.log(`   To: ${opts.to}`)
    // eslint-disable-next-line no-console
    console.log(`   Subject: ${opts.subject}`)
    if (opts.text) {
      // eslint-disable-next-line no-console
      console.log(`   Body:\n${opts.text}\n`)
    }
  }

  return { ok: true, provider: 'console', messageId: `dev-${Date.now()}` }
}

/**
 * Branded responsive email template builder
 */
function renderEmailWrapper(content: string): string {
  return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #0b0f17; color: #e2e8f0; margin: 0; padding: 24px; }
    .card { max-width: 580px; margin: 0 auto; background: #131b2e; border: 1px solid #1e293b; border-radius: 12px; overflow: hidden; box-shadow: 0 10px 25px rgba(0,0,0,0.5); }
    .header { padding: 24px 32px; background: #0f172a; border-bottom: 1px solid #1e293b; display: flex; align-items: center; }
    .logo { font-size: 20px; font-weight: 800; letter-spacing: 0.1em; color: #f8fafc; text-transform: uppercase; }
    .logo span { color: #f59e0b; }
    .body { padding: 32px; font-size: 15px; line-height: 1.6; color: #cbd5e1; }
    .btn { display: inline-block; padding: 12px 28px; background: #f59e0b; color: #0b0f17; text-decoration: none; font-weight: 600; border-radius: 6px; margin: 24px 0; text-align: center; }
    .footer { padding: 20px 32px; background: #0f172a; border-top: 1px solid #1e293b; font-size: 12px; color: #64748b; }
    .badge { display: inline-block; padding: 4px 8px; border-radius: 4px; font-size: 12px; font-weight: 600; background: #334155; color: #f8fafc; }
    .highlight-box { background: #1e293b; border-left: 4px solid #f59e0b; padding: 12px 16px; margin: 16px 0; border-radius: 4px; }
  </style>
</head>
<body>
  <div class="card">
    <div class="header">
      <div class="logo">GAVEL<span>.</span></div>
    </div>
    <div class="body">
      ${content}
    </div>
    <div class="footer">
      This is an automated notification from GAVEL Forensic Reconciliation.<br>
      Please do not reply directly to this email.
    </div>
  </div>
</body>
</html>
  `.trim()
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function safeHref(url: string): string {
  const trimmed = url.trim()
  if (trimmed.startsWith('https://') || trimmed.startsWith('http://') || trimmed.startsWith('/')) {
    return escapeHtml(trimmed)
  }
  return '#'
}

/**
 * Team invitation email
 */
export async function sendInviteEmail(params: {
  to: string
  inviteUrl: string
  tenantName?: string
  role: string
  inviterName?: string
}): Promise<EmailDeliveryResult> {
  const orgTextHtml = params.tenantName ? ` for <strong>${escapeHtml(params.tenantName)}</strong>` : ''
  const inviterTextHtml = params.inviterName ? `${escapeHtml(params.inviterName)} has invited you` : `You have been invited`
  const roleHtml = escapeHtml(params.role.toUpperCase())
  const inviteHref = safeHref(params.inviteUrl)
  const inviteUrlHtml = escapeHtml(params.inviteUrl)

  const orgText = params.tenantName ? ` for ${params.tenantName}` : ''
  const inviterText = params.inviterName ? `${params.inviterName} has invited you` : `You have been invited`

  const html = renderEmailWrapper(`
    <h2 style="margin-top:0; color:#f8fafc; font-size:20px;">Welcome to GAVEL</h2>
    <p>${inviterTextHtml} to join GAVEL${orgTextHtml} as a <span class="badge">${roleHtml}</span>.</p>
    <p>GAVEL cross-examines contract SOWs, delivery records, and billing data to uncover delivery-billing discrepancies.</p>
    <div style="text-align:center;">
      <a href="${inviteHref}" class="btn">Accept Invitation & Set Password</a>
    </div>
    <p style="font-size:13px; color:#94a3b8;">
      Or paste this URL into your browser:<br>
      <a href="${inviteHref}" style="color:#f59e0b; word-break:break-all;">${inviteUrlHtml}</a>
    </p>
    <div class="highlight-box">
      <strong>Security notice:</strong> This invitation link is valid for 72 hours.
    </div>
  `)

  const text = `
Welcome to GAVEL!
${inviterText} to join GAVEL${orgText} as ${params.role}.

Accept your invitation and set your password here:
${params.inviteUrl}

This link is valid for 72 hours.
  `.trim()

  return sendEmail({
    to: params.to,
    subject: `Invitation to join GAVEL${params.tenantName ? ` (${params.tenantName})` : ''}`,
    html,
    text,
  })
}

/**
 * Password reset request email
 */
export async function sendPasswordResetEmail(params: {
  to: string
  resetUrl: string
}): Promise<EmailDeliveryResult> {
  const resetHref = safeHref(params.resetUrl)
  const resetUrlHtml = escapeHtml(params.resetUrl)

  const html = renderEmailWrapper(`
    <h2 style="margin-top:0; color:#f8fafc; font-size:20px;">Reset Your GAVEL Password</h2>
    <p>We received a request to reset your password for your GAVEL account.</p>
    <div style="text-align:center;">
      <a href="${resetHref}" class="btn">Reset Password</a>
    </div>
    <p style="font-size:13px; color:#94a3b8;">
      Or paste this URL into your browser:<br>
      <a href="${resetHref}" style="color:#f59e0b; word-break:break-all;">${resetUrlHtml}</a>
    </p>
    <div class="highlight-box">
      <strong>Security note:</strong> This password reset link expires in 24 hours. If you did not request this reset, you can safely ignore this message.
    </div>
  `)

  const text = `
Reset Your GAVEL Password

Use the link below to set a new password:
${params.resetUrl}

This link expires in 24 hours. If you did not request this, please ignore this email.
  `.trim()

  return sendEmail({
    to: params.to,
    subject: 'Reset your GAVEL password',
    html,
    text,
  })
}

/**
 * Critical audit finding alert email
 */
export async function sendFindingAlertEmail(params: {
  to: string
  clientName: string
  findingTitle: string
  impactAmount: number
  currency: string
  findingUrl: string
}): Promise<EmailDeliveryResult> {
  const formattedAmount = `${params.currency} ${params.impactAmount.toLocaleString('en-US')}`
  const clientNameHtml = escapeHtml(params.clientName)
  const findingTitleHtml = escapeHtml(params.findingTitle)
  const formattedAmountHtml = escapeHtml(formattedAmount)
  const findingHref = safeHref(params.findingUrl)

  const html = renderEmailWrapper(`
    <h2 style="margin-top:0; color:#ef4444; font-size:20px;">⚠️ High-Value Forensic Finding Alert</h2>
    <p>A high-impact reconciliation discrepancy was flagged for <strong>${clientNameHtml}</strong>.</p>
    <div class="highlight-box">
      <div style="font-size:16px; font-weight:700; color:#f8fafc; margin-bottom:4px;">${findingTitleHtml}</div>
      <div style="font-size:18px; font-weight:800; color:#f59e0b;">Unbilled / Exposure Impact: ${formattedAmountHtml}</div>
    </div>
    <div style="text-align:center;">
      <a href="${findingHref}" class="btn">Review Finding in GAVEL</a>
    </div>
  `)

  const text = `
High-Value Finding Alert for ${params.clientName}
Finding: ${params.findingTitle}
Impact: ${formattedAmount}

Review finding: ${params.findingUrl}
  `.trim()

  return sendEmail({
    to: params.to,
    subject: `[GAVEL Alert] High-impact finding for ${params.clientName} (${formattedAmount})`,
    html,
    text,
  })
}
