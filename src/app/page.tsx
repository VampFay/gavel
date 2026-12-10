'use client'

import dynamic from 'next/dynamic'
import { useAppStore } from '@/stores/app-store'
import { AppShell } from '@/components/gavel/app-shell'
import { LandingView } from '@/components/gavel/landing-view'

const DashboardView = dynamic(
  () => import('@/components/gavel/dashboard-view').then(m => m.DashboardView),
  { ssr: false }
)
const AuditsView = dynamic(
  () => import('@/components/gavel/audits-view').then(m => m.AuditsView),
  { ssr: false }
)
const AuditDetailView = dynamic(
  () => import('@/components/gavel/audit-detail-view').then(m => m.AuditDetailView),
  { ssr: false }
)
const ReviewQueueView = dynamic(
  () => import('@/components/gavel/review-queue-view').then(m => m.ReviewQueueView),
  { ssr: false }
)
const FindingDetailView = dynamic(
  () => import('@/components/gavel/finding-detail-view').then(m => m.FindingDetailView),
  { ssr: false }
)
const MonitoringView = dynamic(
  () => import('@/components/gavel/monitoring-view').then(m => m.MonitoringView),
  { ssr: false }
)
const PricingView = dynamic(
  () => import('@/components/gavel/pricing-view').then(m => m.PricingView),
  { ssr: false }
)
const TeamView = dynamic(
  () => import('@/components/gavel/team-view').then(m => m.TeamView),
  { ssr: false }
)
const IntakeModal = dynamic(
  () => import('@/components/gavel/intake-modal').then(m => m.IntakeModal),
  { ssr: false }
)

export default function Home() {
  const { view, intakeOpen } = useAppStore()

  return (
    <AppShell>
      {view === 'landing' && <LandingView />}
      {view === 'dashboard' && <DashboardView />}
      {view === 'audits' && <AuditsView />}
      {view === 'audit_detail' && <AuditDetailView />}
      {view === 'review_queue' && <ReviewQueueView />}
      {view === 'finding_detail' && <FindingDetailView />}
      {view === 'monitoring' && <MonitoringView />}
      {view === 'pricing' && <PricingView />}
      {view === 'team' && <TeamView />}
      {intakeOpen && <IntakeModal />}
    </AppShell>
  )
}
