import { NextRequest } from 'next/server'
import { db } from '@/lib/db'
import { ok, fail, invalidRequest, withErrorHandler } from '@/lib/api'
import { getRequestId } from '@/lib/actor'
import { requireRole } from '@/lib/auth'
import { toDecimal, money } from '@/lib/money'
import { runEngine, DEFAULT_RULES } from '@/lib/engine'
import type { Rule } from '@/lib/engine'
import type { FindingType } from '@/lib/engine/finding-types'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * POST /api/audits/[clientId]/reconcile
 *
 * Runs the deterministic reconciliation engine against the given client's
 * contract + delivery + billing snapshot, idempotently upserting Findings
 * into the DB. This is the actual product — the endpoint that takes
 * contract + delivery + billing data and produces findings (was missing
 * entirely before this commit, see audit P0-1).
 *
 * Auth: admin only — running the engine writes Findings to the audit log
 * and is a privileged audit action.
 *
 * Body (optional):
 *   {
 *     "rules": ["missed_milestone", "unbilled_overage", "scope_expansion"]
 *   }
 *   If `rules` is omitted, all rules run.
 *
 * Response:
 *   {
 *     "ok": true,
 *     "created": N,      // new findings written
 *     "updated": N,      // existing findings updated with new evidence
 *     "skipped": N,      // existing findings unchanged (already in terminal state)
 *     "adopted": N,      // pre-signature legacy rows stamped with a signature
 *     "ruleStats": {...},
 *     "findings": [...]  // the resulting FindingDrafts (read-only)
 *   }
 *
 * Idempotency:
 *   A Finding is identified by its `signature` column — the engine
 *   produces drafts with deterministic signatures like
 *   `missed_milestone:<contractId>:<milestoneExternalId>`. Re-running
 *   the engine finds the same Finding row (or creates it on first run)
 *   EVEN IF the rule's generated title wording changed between runs —
 *   matching by (type, title) broke on title drift (audit v2, finding #1).
 *   Rows created before the signature column existed (signature IS NULL)
 *   are adopted once via a (contractId, type, title) legacy match, then
 *   managed by signature from then on.
 *   Findings in terminal states (approved / dismissed / escalated) are
 *   NOT updated — the reviewer's decision is preserved.
 */
export const POST = withErrorHandler(
  async (
    req: NextRequest,
    { params }: { params: Promise<{ clientId: string }> }
  ) => {
    const { clientId } = await params

    // ── Authorization: admin only ─────────────────────────────────
    const actor = await requireRole(['admin'])
    const requestId = await getRequestId()

    // ── Parse optional body ────────────────────────────────────────
    let requestedRules: FindingType[] | null = null
    if (req.headers.get('content-type')?.includes('application/json')) {
      const text = await req.text()
      if (text) {
        let body: unknown
        try {
          body = JSON.parse(text)
        } catch {
          return invalidRequest('invalid json')
        }
        if (body && typeof body === 'object') {
          const rules = (body as { rules?: unknown }).rules
          if (Array.isArray(rules)) {
            const valid = rules.filter(
              (r): r is FindingType =>
                typeof r === 'string' &&
                DEFAULT_RULES.some(rule => rule.type === (r as FindingType))
            )
            if (valid.length > 0) requestedRules = valid
          }
        }
      }
    }

    // ── Load contract + delivery + billing snapshot ──────────────
    // Pull everything we need in one round-trip, then map to EngineInput.
    const client = await db.client.findUnique({
      where: { id: clientId },
      include: {
        contracts: {
          include: {
            lineItems: true,
            milestones: true,
            exclusions: true,
            changeOrders: true,
            invoices: { include: { lines: true } },
            projects: {
              include: {
                tickets: true,
                codeActivities: true,
              },
            },
          },
        },
      },
    })
    if (!client) return fail('client not found', 404)
    const tenantId = client.tenantId // scoped read ⇒ caller's own tenant
    const contract = client.contracts[0]
    if (!contract) return fail('client has no contract', 404)
    const project = contract.projects[0]
    if (!project) return fail('client has no project', 404)

    // ── Map to EngineInput ───────────────────────────────────────
    const engineInput = {
      contractId: contract.id,
      contractTitle: contract.title,
      currency: contract.currency,
      milestones: contract.milestones.map(m => ({
        id: m.id,
        externalId: m.externalId,
        description: m.description,
        dueDate: m.dueDate,
        value: m.value,
        currency: m.currency,
      })),
      lineItems: contract.lineItems.map(li => ({
        id: li.id,
        description: li.description,
        rate: li.rate,
        rateUnit: li.rateUnit,
        quantity: li.quantity,
        milestone: li.milestone,
        deliveryDate: li.deliveryDate,
      })),
      exclusions: contract.exclusions.map(e => ({
        id: e.id,
        clause: e.clause,
        description: e.description,
      })),
      changeOrders: contract.changeOrders.map(co => ({
        id: co.id,
        title: co.title,
        description: co.description,
        value: co.value,
        signedDate: co.signedDate,
      })),
      tickets: project.tickets.map(t => ({
        id: t.id,
        externalId: t.externalId,
        title: t.title,
        type: t.type,
        status: t.status,
        assignee: t.assignee,
        externalCreated: t.externalCreated,
        externalUpdated: t.externalUpdated,
        description: t.description,
      })),
      codeActivities: project.codeActivities.map(a => ({
        id: a.id,
        type: a.type,
        ref: a.ref,
        title: a.title,
        author: a.author,
        timestamp: a.timestamp,
        additions: a.additions,
        deletions: a.deletions,
        filesChanged: a.filesChanged,
        url: a.url,
      })),
      invoices: contract.invoices.map(inv => ({
        id: inv.id,
        number: inv.number,
        issueDate: inv.issueDate,
        dueDate: inv.dueDate,
        status: inv.status,
        total: inv.total,
        currency: inv.currency,
        lines: inv.lines.map(line => ({
          id: line.id,
          description: line.description,
          amount: line.amount,
          periodStart: line.periodStart,
          periodEnd: line.periodEnd,
        })),
      })),
    }

    // ── Run the engine ────────────────────────────────────────────
    const rulesToRun: Rule[] = requestedRules
      ? DEFAULT_RULES.filter(r => requestedRules.includes(r.type))
      : DEFAULT_RULES
    const output = runEngine(engineInput, { rules: rulesToRun })

    // ── Idempotently persist findings ─────────────────────────────
    // Match order per finding draft:
    //   1. signature match — the normal path for engine-managed findings
    //      (unique column; survives title wording changes).
    //   2. legacy adoption — rows created before the signature column
    //      existed (signature NULL) are matched once by
    //      (contractId, type, title) and stamped with the draft's
    //      signature, so every later run hits path 1.
    // Then: exists + non-terminal → update (wipe + re-insert evidence);
    // exists + terminal → skip (preserve the reviewer's decision);
    // not exists → create.
    let created = 0
    let updated = 0
    let skipped = 0
    let adopted = 0

    await db.$transaction(async tx => {
      const allSignatures = output.findings.map(f => f.signature)
      const existingFindings = allSignatures.length > 0
        ? await tx.finding.findMany({
            where: { signature: { in: allSignatures } },
          })
        : []
      const matchMap = new Map<string, (typeof existingFindings)[0]>()
      for (const ef of existingFindings) {
        if (ef.signature) matchMap.set(ef.signature, ef)
      }

      // Check if any drafts need legacy adoption (pre-signature rows)
      const unmatchedDrafts = output.findings.filter(f => !matchMap.has(f.signature))
      if (unmatchedDrafts.length > 0) {
        const legacyCandidates = await tx.finding.findMany({
          where: {
            contractId: contract.id,
            signature: null,
          },
        })
        if (legacyCandidates.length > 0) {
          const legacyMap = new Map<string, (typeof legacyCandidates)[0]>()
          for (const lf of legacyCandidates) {
            legacyMap.set(`${lf.type}::${lf.title}`, lf)
          }
          for (const draft of unmatchedDrafts) {
            const key = `${draft.type}::${draft.title}`
            const legacy = legacyMap.get(key)
            if (legacy) {
              await tx.finding.update({
                where: { id: legacy.id },
                data: { signature: draft.signature },
              })
              const updatedLegacy = { ...legacy, signature: draft.signature }
              matchMap.set(draft.signature, updatedLegacy)
              legacyMap.delete(key) // Don't match the same legacy twice
              adopted++
            }
          }
        }
      }

      // Partition into updates vs creates
      const toUpdate: Array<{ matchId: string; draft: (typeof output.findings)[0] }> = []
      const toCreate: Array<(typeof output.findings)[0]> = []

      for (const draft of output.findings) {
        const match = matchMap.get(draft.signature)
        if (match) {
          if (match.status !== 'pending_review') {
            // Reviewer has acted on this finding — preserve their decision.
            skipped++
            continue
          }
          toUpdate.push({ matchId: match.id, draft })
        } else {
          toCreate.push(draft)
        }
      }

      // Batch wipe old evidence for all updated findings in a single query
      if (toUpdate.length > 0) {
        await tx.findingEvidence.deleteMany({
          where: { findingId: { in: toUpdate.map(u => u.matchId) } },
        })
      }

      type EvidenceInsert = {
        tenantId: string
        findingId: string
        evidenceType: string
        source: string
        refId: string | null
        title: string
        detail: string | null
        timestamp: Date | null
        weight: number
      }
      const allEvidence: EvidenceInsert[] = []

      // Perform updates
      for (const { matchId, draft } of toUpdate) {
        await tx.finding.update({
          where: { id: matchId },
          data: {
            // Title syncs to the rule's current wording (the signature,
            // not the title, is the identity — so this is safe).
            title: draft.title,
            summary: draft.summary,
            impactAmount: toDecimal(draft.impactAmount),
            confidence: draft.confidence,
            confidenceScore: draft.confidenceScore,
            confidenceBreakdown: JSON.stringify(draft.confidenceBreakdown),
            assessment: draft.assessment,
            recommendedAction: draft.recommendedAction,
            contractClause: draft.contractClause,
            billingState: draft.billingState,
          },
        })
        for (const e of draft.evidence) {
          allEvidence.push({
            tenantId,
            findingId: matchId,
            evidenceType: e.evidenceType,
            source: e.source,
            refId: e.refId,
            title: e.title,
            detail: e.detail,
            timestamp: e.timestamp,
            weight: e.weight,
          })
        }
        updated++
      }

      // Perform creates
      for (const draft of toCreate) {
        const newFinding = await tx.finding.create({
          data: {
            tenantId,
            contractId: contract.id,
            projectId: project.id,
            type: draft.type,
            signature: draft.signature,
            title: draft.title,
            summary: draft.summary,
            impactAmount: toDecimal(draft.impactAmount),
            confidence: draft.confidence,
            confidenceScore: draft.confidenceScore,
            confidenceBreakdown: JSON.stringify(draft.confidenceBreakdown),
            assessment: draft.assessment,
            recommendedAction: draft.recommendedAction,
            contractClause: draft.contractClause,
            billingState: draft.billingState,
            status: 'pending_review',
          },
        })
        for (const e of draft.evidence) {
          allEvidence.push({
            tenantId,
            findingId: newFinding.id,
            evidenceType: e.evidenceType,
            source: e.source,
            refId: e.refId,
            title: e.title,
            detail: e.detail,
            timestamp: e.timestamp,
            weight: e.weight,
          })
        }
        created++
      }

      // Batch insert all evidence across both updated and created findings
      if (allEvidence.length > 0) {
        await tx.findingEvidence.createMany({
          data: allEvidence,
        })
      }

      // Single audit-log entry for the engine run (not per-finding —
      // the per-finding audit entries are written by the PATCH /findings/[id]
      // route when a reviewer acts on them).
      await tx.auditLog.create({
        data: {
          tenantId,
          actorId: actor.id,
          actor: actor.email,
          action: 'reconcile',
          entityType: 'contract',
          entityId: contract.id,
          detail: `Engine run — rules: ${rulesToRun.map(r => r.type).join(', ')}; created ${created}, updated ${updated}, skipped ${skipped}, adopted ${adopted}`,
          requestId: requestId ?? undefined,
        },
      })
    })

    return ok({
      created,
      updated,
      skipped,
      adopted,
      ruleStats: output.ruleStats,
      findings: output.findings.map(f => ({
        ...f,
        impactAmount: money(f.impactAmount),
      })),
    })
  }
)
