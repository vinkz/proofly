import Link from 'next/link';
import { redirect } from 'next/navigation';
import type { ReactNode } from 'react';

import { getSupabaseUser, supabaseServerReadOnly } from '@/lib/supabaseServer';
import { getProfile } from '@/server/profile';
import {
  getMissingOnboardingFields,
  isOnboardingProfileComplete,
} from '@/lib/onboarding-profile';
import {
  fillAwaitingLandlordJobMyself,
  listAwaitingLandlordJobsForDashboard,
  listJobs,
} from '@/server/jobs';
import {
  dismissJobRequest,
  listPendingJobRequestsForDashboard,
  type DashboardJobRequest,
} from '@/server/job-requests';
import { getNextRenewalToSend } from '@/server/renewals';
import { JOB_TYPE_LABELS, type JobType } from '@/types/job-records';
import { formatDisplayAddress, toTitleCase } from '@/lib/address';
import { GetStartedCard } from './_components/get-started-card';
import { FreeCp12CarryOver } from './_components/free-cp12-carry-over';

type BasicJob = {
  id: string;
  client_name: string;
  address: string;
  status: string;
  created_at: string;
  job_type?: string | null;
  title?: string | null;
  scheduled_for?: string | null;
  certificate_type?: string | null;
  parent_job_id?: string | null;
};

// A Gas Warning Notice raised from a CP12 is a linked follow-up job (parent_job_id
// set). It is bundled under its parent on the parent's completion page, so it must
// not appear as its own standalone card in the dashboard job lists.
function isFollowUpJob(job: BasicJob): boolean {
  return (
    Boolean(job.parent_job_id) &&
    (job.certificate_type === 'gas_warning_notice' || job.job_type === 'warning_notice')
  );
}
type UpcomingJob = BasicJob & { prepComplete: boolean };
const PREP_REQUIRED_FIELD_KEYS = [
  'job_address_name',
  'job_address_line1',
  'job_postcode',
  'job_tel',
  'landlord_name',
  'landlord_address_line1',
  'landlord_city',
  'landlord_postcode',
] as const;

const DASHBOARD_JOB_TYPE_LABELS: Partial<Record<JobType, string>> = {
  safety_check: 'CP12',
  service: 'Boiler Service',
  safety_check_service: 'CP12 + Service',
  installation: 'Commissioning',
  warning_notice: 'Gas Warning Notice',
  general: 'General Works',
};

export default async function DashboardPage({
  searchParams,
}: {
  searchParams?: Promise<{ date?: string }>;
}) {
  const resolvedSearchParams = await searchParams;
  const supabase = await supabaseServerReadOnly();
  const user = await getSupabaseUser(supabase);

  if (!user) redirect('/login');

  const [{ profile }, jobGroups, jobRequests, awaitingLandlordJobs, nextRenewal] = await Promise.all([
    getProfile(),
    listJobs(),
    listPendingJobRequestsForDashboard(),
    listAwaitingLandlordJobsForDashboard(),
    getNextRenewalToSend(),
  ]);
  const activeJobs = (jobGroups.active as BasicJob[]).filter((job) => !isFollowUpJob(job));
  const completedJobs = (jobGroups.completed as BasicJob[]).filter((job) => !isFollowUpJob(job));

  const now = new Date();
  const awaitingSignatures = activeJobs.filter((job) => job.status === 'awaiting_signatures').length;
  const { count: followUpsDueCount, error: followUpsDueErr } = await (
    // certificate_type and parent_job_id are legacy migration columns not present in every generated type.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    supabase as any
  )
    .from('jobs')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', user.id)
    .eq('certificate_type', 'gas_warning_notice')
    .not('parent_job_id', 'is', null)
    .in('status', ['draft', 'prepared']);
  if (followUpsDueErr && !['42703', 'PGRST204'].includes(followUpsDueErr.code ?? '')) {
    throw new Error(followUpsDueErr.message);
  }
  const followUpsDue = followUpsDueCount ?? 0;

  const displayName =
    profile?.full_name && profile.full_name.trim().length
      ? profile.full_name.trim().split(/\s+/)[0]
      : user.email;
  const latestRequest = jobRequests[0] ?? null;
  const profileMissingFields = getMissingOnboardingFields(profile);
  const certificateProfileComplete = isOnboardingProfileComplete(profile);
  const invoiceMissingFields = getInvoiceSetupMissingFields(profile);
  const signatureSaved = !!(profile as Record<string, unknown> | null)?.saved_signature_url;
  const rawStandardRates = (profile as Record<string, unknown> | null)?.standard_rates;
  const cp12Rate =
    rawStandardRates && typeof rawStandardRates === 'object' && !Array.isArray(rawStandardRates)
      ? (rawStandardRates as Record<string, unknown>).cp12
      : null;
  const hasStandardRate = !!(cp12Rate && Number(cp12Rate) > 0);
  // Only the fields a certificate legally needs earn a prompt. Invoice details,
  // a saved signature and standard rates are conveniences: they show as the
  // card's "Optional" row and must never nag an engineer who can already issue.
  const completionJobs = activeJobs
    .filter((job) => isIssuedJob(job))
    .sort((a, b) => new Date(b.created_at ?? '').getTime() - new Date(a.created_at ?? '').getTime());

  const upcomingJobsBase = activeJobs
    .filter((job) => job.scheduled_for && isTodayOrFuture(job.scheduled_for, now))
    .sort((a, b) => new Date(a.scheduled_for ?? '').getTime() - new Date(b.scheduled_for ?? '').getTime());
  const upcomingJobIds = upcomingJobsBase.map((job) => job.id);
  const { data: prepFieldRows, error: prepFieldErr } = upcomingJobIds.length
    ? await supabase
        .from('job_fields')
        .select('job_id, field_key, value')
        .in('job_id', upcomingJobIds)
        .in('field_key', [...PREP_REQUIRED_FIELD_KEYS])
    : { data: [], error: null };
  if (prepFieldErr) throw new Error(prepFieldErr.message);

  const prepFieldsByJob = (prepFieldRows ?? []).reduce<Record<string, Set<string>>>((acc, row) => {
    const jobId = row.job_id ?? '';
    const fieldKey = row.field_key ?? '';
    if (!jobId || !fieldKey || !row.value?.trim()) return acc;
    const current = acc[jobId] ?? new Set<string>();
    current.add(fieldKey);
    acc[jobId] = current;
    return acc;
  }, {});

  const upcomingJobs: UpcomingJob[] = upcomingJobsBase.map((job) => {
    const savedFields = prepFieldsByJob[job.id] ?? new Set<string>();
    return {
      ...job,
      prepComplete: PREP_REQUIRED_FIELD_KEYS.every((field) => savedFields.has(field)),
    };
  });
  const nextUpcomingJob = upcomingJobs[0] ?? null;
  const calendarJobs = [...upcomingJobs, ...completedJobs].filter((job) => getJobCalendarDate(job));
  const selectedDate = normalizeDateOnly(
    resolvedSearchParams?.date ?? getJobCalendarDate(nextUpcomingJob) ?? new Date().toISOString().slice(0, 10),
  );
  const calendarMonth = buildCalendarMonth(selectedDate, calendarJobs);
  const selectedDayJobs = calendarJobs
    .filter((job) => getJobCalendarDate(job) === selectedDate)
    .sort((a, b) => {
      const left = new Date(a.scheduled_for ?? a.created_at ?? '').getTime();
      const right = new Date(b.scheduled_for ?? b.created_at ?? '').getTime();
      return left - right;
    });
  const monthCompletedJobs = calendarMonth.monthJobs.filter((job) => isCompletedJob(job)).length;
  const todayKey = new Date().toISOString().slice(0, 10);

  return (
    <div className="mx-auto w-full max-w-2xl space-y-5 px-4 pb-12 pt-2">
      {/* Page header — slim greeting + primary CTA (full top nav is a future layout pass) */}
      <header className="flex items-center justify-between gap-3 pt-1">
        <div>
          <p className="text-[11px] font-medium uppercase tracking-[0.5px] text-[var(--color-text-eyebrow)]">
            Welcome back
          </p>
          <h1 className="text-[18px] font-medium text-[var(--color-text-primary)]">{displayName}</h1>
        </div>
        <div className="flex items-center gap-2">
          <Link
            href="/jobs/new"
            className="hidden h-9 items-center justify-center gap-1.5 rounded-[20px] bg-[var(--color-cta)] px-4 text-[13px] font-medium text-[var(--color-cta-fg)] transition-colors hover:bg-[var(--color-text-primary)] lg:inline-flex"
          >
            <PlusIcon />
            New job
          </Link>
        </div>
      </header>

      {/* Renders only when a free-tool certificate is waiting in this browser. */}
      <FreeCp12CarryOver />

      {/* Inbound Requests */}
      <section className="space-y-2">
        <div className="flex items-center gap-2 px-0.5">
          <h2 className="text-[13px] font-medium text-[var(--color-text-primary)]">Inbound requests</h2>
          {jobRequests.length ? (
            <span className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-[10px] bg-[var(--color-red-bg)] px-1.5 text-[11px] font-medium text-[var(--color-red)]">
              {jobRequests.length}
            </span>
          ) : null}
        </div>

        {latestRequest ? (
          <JobRequestCard request={latestRequest} />
        ) : (
          <GetStartedCard
            profileMissingFields={profileMissingFields}
            certificateProfileComplete={certificateProfileComplete}
            invoiceMissingFields={invoiceMissingFields}
            signatureSaved={signatureSaved}
            hasStandardRate={hasStandardRate}
          />
        )}
      </section>

      {latestRequest && !certificateProfileComplete ? (
        <section className="space-y-2">
          <div className="flex items-center gap-2 px-0.5">
            <h2 className="text-[13px] font-medium text-[var(--color-text-primary)]">Account setup</h2>
          </div>
          <GetStartedCard
            profileMissingFields={profileMissingFields}
            certificateProfileComplete={certificateProfileComplete}
            invoiceMissingFields={invoiceMissingFields}
            signatureSaved={signatureSaved}
            hasStandardRate={hasStandardRate}
          />
        </section>
      ) : null}

      {nextRenewal ? (
        <section className="space-y-2">
          <div className="flex items-center gap-2 px-0.5">
            <h2 className="text-[13px] font-medium text-[var(--color-text-primary)]">Renewal to send</h2>
            {nextRenewal.dueToSend ? (
              <span className="inline-flex h-[18px] items-center justify-center rounded-[10px] bg-[var(--color-amber-bg)] px-1.5 text-[11px] font-medium text-[var(--color-amber)]">
                Due now
              </span>
            ) : null}
          </div>
          <Link
            href={nextRenewal.completeHref}
            className="block overflow-hidden rounded-[16px] border-[0.5px] border-[var(--color-border-tertiary)] bg-[var(--color-background-primary)] px-4 py-4 transition-colors hover:border-[var(--color-border-secondary)]"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <p className="truncate text-[14px] font-medium text-[var(--color-text-primary)]">{nextRenewal.address}</p>
                <p className="mt-0.5 text-[12px] text-[var(--color-text-secondary)]">
                  {nextRenewal.renewalDue
                    ? `CP12 renewal due ${new Date(nextRenewal.renewalDue).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}`
                    : 'CP12 renewal coming up'}
                </p>
              </div>
              <span className="shrink-0 self-center rounded-[8px] bg-[var(--color-cta)] px-2.5 py-1 text-[11px] font-medium text-[var(--color-cta-fg)]">
                Send request →
              </span>
            </div>
          </Link>
        </section>
      ) : null}

      {awaitingLandlordJobs.length ? (
        <section className="space-y-2">
          <div className="flex items-center gap-2 px-0.5">
            <h2 className="text-[13px] font-medium text-[var(--color-text-primary)]">Waiting for landlord</h2>
            <span className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-[10px] bg-[var(--color-action-bg)] px-1.5 text-[11px] font-medium text-[var(--color-action)]">
              {awaitingLandlordJobs.length}
            </span>
          </div>
          <div className="space-y-2">
            {awaitingLandlordJobs.map((job) => (
              <article
                key={job.id}
                className="overflow-hidden rounded-[16px] border-[0.5px] border-[var(--color-border-tertiary)] bg-[var(--color-background-primary)]"
              >
                <div className="px-4 pt-4 pb-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-[14px] font-medium text-[var(--color-text-primary)]">
                        {job.clientName ?? job.title ?? 'Awaiting landlord details'}
                      </p>
                      <p className="mt-0.5 text-[12px] text-[var(--color-text-secondary)]">
                        {getDashboardJobTypeLabel(job.jobType)} · Waiting for landlord details
                      </p>
                    </div>
                    <span className="shrink-0 rounded-[8px] bg-[var(--color-action-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--color-action)]">
                      Awaiting
                    </span>
                  </div>
                  {job.prefillUrl ? (
                    <p className="mt-2 truncate rounded-[8px] bg-[var(--color-background-tertiary)] px-2.5 py-1.5 text-[11px] text-[var(--color-text-tertiary)]">
                      {job.prefillUrl}
                    </p>
                  ) : null}
                </div>
                <div className="flex items-center gap-2 border-t-[0.5px] border-[var(--color-border-tertiary)] px-4 pb-3 pt-2.5">
                  {job.prefillUrl ? (
                    <a
                      href={`mailto:?subject=CertNow job details&body=${encodeURIComponent(job.prefillUrl)}`}
                      className="inline-flex h-9 flex-1 items-center justify-center rounded-[18px] border-[0.5px] border-[var(--color-border-secondary)] text-[13px] font-medium text-[var(--color-text-primary)]"
                    >
                      Share link
                    </a>
                  ) : null}
                  <form
                    action={async () => {
                      'use server';
                      await fillAwaitingLandlordJobMyself(job.id);
                      const route =
                        job.jobType === 'service'
                          ? 'boiler_service'
                          : job.jobType === 'warning_notice'
                            ? 'gas_warning_notice'
                            : 'cp12';
                      redirect(`/wizard/create/${route}?jobId=${job.id}&startStep=1`);
                    }}
                    className={job.prefillUrl ? 'flex-[2]' : 'flex-1'}
                  >
                    <button
                      type="submit"
                      className="inline-flex h-9 w-full items-center justify-center rounded-[18px] bg-[var(--color-cta)] text-[13px] font-medium text-[var(--color-cta-fg)]"
                    >
                      Fill in myself
                    </button>
                  </form>
                </div>
              </article>
            ))}
          </div>
        </section>
      ) : null}

      {completionJobs.length ? (
        <section className="space-y-2">
          <div className="flex items-center gap-2 px-0.5">
            <h2 className="text-[13px] font-medium text-[var(--color-text-primary)]">Needs review</h2>
            <span className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-[10px] bg-[var(--color-amber-bg)] px-1.5 text-[11px] font-medium text-[var(--color-amber)]">
              {completionJobs.length}
            </span>
          </div>
          <div className="space-y-2">
            {completionJobs.map((job) => (
              <DashboardJobRow key={job.id} job={job} leadingDate />
            ))}
          </div>
        </section>
      ) : null}

      {/* Calendar */}
      <section className="space-y-2">
        <div className="flex items-center justify-between px-0.5">
          <h2 className="text-[15px] font-medium text-[var(--color-text-primary)]">{calendarMonth.label}</h2>
          <div className="flex items-center gap-1.5">
            <Link
              href={`/dashboard?date=${calendarMonth.previousMonthDate}`}
              aria-label="Previous month"
              scroll={false}
              className="inline-flex h-8 w-8 items-center justify-center rounded-full border-[0.5px] border-[var(--color-border-secondary)] bg-[var(--color-background-primary)] text-[var(--color-text-secondary)] transition-colors hover:bg-[var(--color-background-tertiary)] hover:text-[var(--color-text-primary)]"
            >
              <ChevronLeftIcon />
            </Link>
            <Link
              href={`/dashboard?date=${calendarMonth.nextMonthDate}`}
              aria-label="Next month"
              scroll={false}
              className="inline-flex h-8 w-8 items-center justify-center rounded-full border-[0.5px] border-[var(--color-border-secondary)] bg-[var(--color-background-primary)] text-[var(--color-text-secondary)] transition-colors hover:bg-[var(--color-background-tertiary)] hover:text-[var(--color-text-primary)]"
            >
              <ChevronRightIcon />
            </Link>
          </div>
        </div>

        <div className="grid grid-cols-7 gap-1 px-0.5 text-center text-[11px] font-medium text-[var(--color-text-tertiary)]">
          {['M', 'T', 'W', 'T', 'F', 'S', 'S'].map((day, idx) => (
            <div key={`${day}-${idx}`} className="py-1">
              {day}
            </div>
          ))}
        </div>

        <div className="grid grid-cols-7 gap-1 px-0.5">
          {calendarMonth.days.map((day) => {
            const isSelected = day.date === selectedDate;
            const isToday = day.date === todayKey;
            const hasJobs = day.jobs.length > 0;
            const hasAmber = day.jobs.some((job) => needsPrep(job));
            const cellTone = isToday
              ? 'bg-[var(--color-cta)] text-[var(--color-cta-fg)]'
              : isSelected
                ? 'bg-[var(--color-action-bg)] text-[var(--color-action)]'
                : day.isCurrentMonth
                  ? hasJobs
                    ? 'bg-[var(--color-background-primary)] text-[var(--color-text-primary)]'
                    : 'bg-transparent text-[var(--color-text-secondary)]'
                  : 'bg-transparent text-[var(--color-text-tertiary)]';
            const dotColor = isToday
              ? 'bg-white'
              : hasAmber
                ? 'bg-[var(--color-amber)]'
                : 'bg-[var(--color-action)]';

            return (
              <Link
                key={day.date}
                href={`/dashboard?date=${day.date}`}
                scroll={false}
                className={`flex aspect-square flex-col items-center justify-center gap-0.5 rounded-[8px] text-[13px] font-medium transition-colors ${cellTone}`}
              >
                <span className={hasJobs || isToday || isSelected ? 'font-medium' : 'font-normal'}>
                  {day.dayNumber}
                </span>
                {hasJobs ? (
                  <span className={`h-1 w-1 rounded-full ${dotColor}`} aria-hidden="true" />
                ) : (
                  <span className="h-1 w-1" aria-hidden="true" />
                )}
              </Link>
            );
          })}
        </div>
      </section>

      {/* Selected day jobs */}
      <section className="space-y-2">
        <p className="px-1 text-[10px] font-medium uppercase tracking-[1px] text-[var(--color-text-eyebrow)]">
          {formatSelectedDate(selectedDate)}
        </p>

        {selectedDayJobs.length ? (
          <div className="space-y-2">
            {selectedDayJobs.map((job) => (
              <DashboardJobRow key={job.id} job={job} />
            ))}
          </div>
        ) : (
          <div className="rounded-[16px] border-[0.5px] border-dashed border-[var(--color-border-secondary)] bg-[var(--color-background-primary)] px-4 py-6 text-center">
            <p className="text-[14px] font-normal text-[var(--color-text-secondary)]">
              No jobs scheduled. Pick another day or create a new job.
            </p>
          </div>
        )}
      </section>

      {/* Stats row */}
      <section className="grid grid-cols-2 gap-2.5">
        <StatCard label="Issued this month" value={monthCompletedJobs} tone="action" />
        <StatCard label="Renewals due" value={followUpsDue} tone="amber" />
        <StatCard label="Awaiting signatures" value={awaitingSignatures} />
        <StatCard label="Total this month" value={calendarMonth.monthJobs.length} />
      </section>

      {/* Item 13 — thumb-reach New job pill on mobile; sits above the bottom tab
          bar (h-14 = 56px) + 12px. Sticky within the page scroll, not fixed. */}
      <div className="pointer-events-none sticky bottom-[68px] z-40 flex justify-end lg:hidden">
        <Link
          href="/jobs/new"
          className="pointer-events-auto inline-flex h-11 items-center justify-center gap-1.5 rounded-full border-[0.5px] border-[var(--color-border-secondary)] bg-[var(--color-cta)] px-[18px] text-[14px] font-medium text-[var(--color-cta-fg)]"
        >
          <PlusIcon />
          New job
        </Link>
      </div>
    </div>
  );
}

function formatTimeShort(dateString: string) {
  if (!dateString) return '';
  return new Date(dateString).toLocaleTimeString(undefined, {
    hour: 'numeric',
    minute: '2-digit',
  });
}

function formatDateShort(dateString: string) {
  if (!dateString) return '';
  return new Date(dateString).toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
  });
}

// Preferred dates come from a free-text field (a single ISO date from the date picker,
// a range, or "Flexible"). Render a lone ISO date as "15 June 2026"; pass anything else through.
function formatPreferredDates(value: string | null | undefined) {
  if (!value) return null;
  const trimmed = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const formatted = new Date(`${trimmed}T00:00:00`).toLocaleDateString('en-GB', {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    });
    return formatted === 'Invalid Date' ? trimmed : formatted;
  }
  return trimmed;
}

function formatRelativeTime(dateString: string | null | undefined) {
  if (!dateString) return null;
  const target = new Date(dateString).getTime();
  if (Number.isNaN(target)) return null;
  const diffMs = Date.now() - target;
  const diffMins = Math.round(diffMs / 60000);
  if (diffMins < 1) return 'just now';
  if (diffMins < 60) return `${diffMins}m ago`;
  const diffHours = Math.round(diffMins / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.round(diffHours / 24);
  return `${diffDays}d ago`;
}

function isTodayOrFuture(dateString: string | null | undefined, reference: Date) {
  if (!dateString) return false;
  const target = new Date(dateString).getTime();
  if (Number.isNaN(target)) return false;
  const todayStart = new Date(reference.getFullYear(), reference.getMonth(), reference.getDate()).getTime();
  return target >= todayStart;
}

function normalizeDateOnly(value: string | null | undefined) {
  const dateOnly = String(value ?? '').trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateOnly)) {
    return new Date().toISOString().slice(0, 10);
  }
  return dateOnly;
}

function getJobCalendarDate(job: BasicJob | null | undefined) {
  if (!job) return '';
  const date = job.scheduled_for ?? job.created_at ?? '';
  if (!date) return '';
  return normalizeDateOnly(date);
}

function buildCalendarMonth(selectedDate: string, jobs: BasicJob[]) {
  const selected = new Date(`${selectedDate}T00:00:00`);
  const year = selected.getFullYear();
  const month = selected.getMonth();
  const firstOfMonth = new Date(year, month, 1);
  const mondayOffset = (firstOfMonth.getDay() + 6) % 7;
  const gridStart = new Date(year, month, 1 - mondayOffset);
  const monthJobs = jobs.filter((job) => {
    const date = getJobCalendarDate(job);
    const parsed = new Date(`${date}T00:00:00`);
    return parsed.getFullYear() === year && parsed.getMonth() === month;
  });

  const days = Array.from({ length: 42 }, (_, index) => {
    const date = new Date(gridStart);
    date.setDate(gridStart.getDate() + index);
    const dateKey = date.toISOString().slice(0, 10);
    return {
      date: dateKey,
      dayNumber: date.getDate(),
      isCurrentMonth: date.getMonth() === month,
      jobs: jobs.filter((job) => getJobCalendarDate(job) === dateKey),
    };
  });

  return {
    days,
    monthJobs,
    label: selected.toLocaleDateString(undefined, { month: 'long', year: 'numeric' }),
    previousMonthDate: new Date(year, month - 1, 1).toISOString().slice(0, 10),
    nextMonthDate: new Date(year, month + 1, 1).toISOString().slice(0, 10),
  };
}

function isCompletedJob(job: BasicJob) {
  return ['completed', 'closed', 'delivered'].includes(String(job.status ?? '').toLowerCase());
}

function isIssuedJob(job: BasicJob) {
  return String(job.status ?? '').toLowerCase() === 'issued';
}

function needsPrep(job: BasicJob & { prepComplete?: boolean }) {
  return (job.job_type === 'safety_check' || job.job_type === 'safety_check_service') && job.prepComplete === false;
}

function formatSelectedDate(dateString: string) {
  return new Date(`${dateString}T00:00:00`).toLocaleDateString(undefined, {
    weekday: 'long',
    month: 'short',
    day: 'numeric',
  });
}

function getUpcomingJobHref(job: BasicJob & { prepComplete?: boolean }) {
  // CP12 / service jobs (single or combined) use their completion checklist as the
  // hub — that's where the engineer lands after accepting or scheduling, and where
  // they open each certificate (the wizard's own prep step runs when they start a
  // cert). Returning them here, rather than dropping them into an editable prep
  // form, keeps the job overview visible and matches the accept flow.
  if (
    job.job_type === 'safety_check' ||
    job.job_type === 'safety_check_service' ||
    job.job_type === 'service'
  ) {
    return `/jobs/${job.id}/complete`;
  }
  if (job.job_type === 'warning_notice') {
    return `/wizard/create/gas_warning_notice?jobId=${job.id}`;
  }
  return `/jobs/${job.id}`;
}

function getUpcomingJobActionLabel(job: BasicJob & { prepComplete?: boolean }) {
  if (isIssuedJob(job)) {
    return 'Review & send';
  }
  if (isCompletedJob(job)) {
    return 'Review';
  }
  // CP12 / service jobs open their completion hub, so "Open" (not "Prepare"/"Start",
  // which imply being dropped straight into a single-certificate wizard step).
  return 'Open';
}

function getDashboardJobTypeLabel(jobType: string | null | undefined) {
  if (!jobType) return 'Job';
  if (jobType in DASHBOARD_JOB_TYPE_LABELS) {
    return DASHBOARD_JOB_TYPE_LABELS[jobType as JobType] ?? jobType;
  }
  if (jobType in JOB_TYPE_LABELS) {
    return JOB_TYPE_LABELS[jobType as JobType];
  }
  return jobType
    .split('_')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function StatCard({
  label,
  value,
  tone = 'default',
}: {
  label: string;
  value: number | string;
  tone?: 'default' | 'action' | 'amber';
}) {
  const valueColor =
    tone === 'action'
      ? 'text-[var(--color-action)]'
      : tone === 'amber'
        ? 'text-[var(--color-amber)]'
        : 'text-[var(--color-text-primary)]';
  return (
    <div className="rounded-[16px] border-[0.5px] border-[var(--color-border-tertiary)] bg-[var(--color-background-primary)] px-4 py-3.5">
      <p className={`text-[26px] font-medium leading-none ${valueColor}`}>{value}</p>
      <p className="mt-2 text-[12px] font-normal text-[var(--color-text-secondary)]">{label}</p>
    </div>
  );
}

function JobRequestCard({ request }: { request: DashboardJobRequest }) {
  const isRenewal = request.requestType === 'renewal';
  const accentColor = isRenewal ? 'bg-[var(--color-red)]' : 'bg-[var(--color-action)]';
  const badgeClass = isRenewal
    ? 'bg-[var(--color-red-bg)] text-[var(--color-red)]'
    : 'bg-[var(--color-action-bg)] text-[var(--color-action)]';
  const badgeLabel = isRenewal ? 'Renewal' : 'New job';
  const relative = formatRelativeTime(request.createdAt);
  const address = formatDisplayAddress(request.propertyAddress) || 'Property address missing';
  const landlordLine = request.landlordName ? toTitleCase(request.landlordName) : request.landlordEmail ?? null;
  const tenantLine = request.tenantName ? toTitleCase(request.tenantName) : null;
  const preferredDatesLine = formatPreferredDates(request.preferredDates);

  return (
    <article className="overflow-hidden rounded-[16px] border-[0.5px] border-[var(--color-border-tertiary)] bg-[var(--color-background-primary)]">
      <div className={`h-[3px] w-full ${accentColor}`} aria-hidden="true" />
      <div className="px-4 py-3.5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <p className="truncate text-[15px] font-medium leading-tight text-[var(--color-text-primary)]">
              {address}
            </p>
            {relative ? (
              <p className="mt-0.5 text-[12px] font-normal text-[var(--color-text-tertiary)]">{relative}</p>
            ) : null}
          </div>
          <span
            className={`inline-flex items-center rounded-[10px] px-2 py-0.5 text-[11px] font-medium ${badgeClass}`}
          >
            {badgeLabel}
          </span>
        </div>

        <div className="mt-3 space-y-[5px]">
          {landlordLine ? (
            <DetailRow icon={<UserIcon />} text={landlordLine} />
          ) : null}
          {tenantLine ? (
            <DetailRow icon={<UsersIcon />} text={`Tenant · ${tenantLine}`} />
          ) : null}
          {preferredDatesLine ? (
            <DetailRow icon={<CalendarIcon />} text={preferredDatesLine} />
          ) : null}
          {isRenewal ? (
            <DetailRow
              icon={<AlertTriangleIcon />}
              text="Renewal flagged — verify expiry"
              tone="danger"
            />
          ) : null}
        </div>
      </div>

      <div className="flex items-center gap-2 border-t-[0.5px] border-[var(--color-border-tertiary)] px-4 pb-3 pt-2.5">
        <Link
          href={`/jobs/new?requestId=${request.id}`}
          className="inline-flex h-9 flex-[2] items-center justify-center rounded-[18px] bg-[var(--color-cta)] text-[13px] font-medium text-[var(--color-cta-fg)] transition-colors hover:bg-[var(--color-text-primary)]"
        >
          Schedule job
        </Link>
        <form
          action={async () => {
            'use server';
            await dismissJobRequest(request.id);
          }}
        >
          <button
            type="submit"
            className="inline-flex h-9 items-center justify-center rounded-[18px] bg-[var(--color-red-bg)] px-3.5 text-[13px] font-medium text-[var(--color-red)] transition-opacity hover:opacity-90"
          >
            Dismiss
          </button>
        </form>
      </div>
    </article>
  );
}

function getInvoiceSetupMissingFields(profile: unknown) {
  const row =
    profile && typeof profile === 'object' && !Array.isArray(profile)
      ? (profile as Record<string, unknown>)
      : null;
  const missing: string[] = [];
  const hasText = (value: unknown) => typeof value === 'string' && value.trim().length > 0;
  if (!hasText(row?.bank_account_name)) missing.push('Account name');
  if (!hasText(row?.bank_sort_code)) missing.push('Sort code');
  if (!hasText(row?.bank_account_number)) missing.push('Account number');

  const standardRates = row?.standard_rates;
  const cp12Rate =
    standardRates && typeof standardRates === 'object' && !Array.isArray(standardRates)
      ? (standardRates as Record<string, unknown>).cp12
      : null;
  if (cp12Rate === null || cp12Rate === undefined || String(cp12Rate).trim() === '') {
    missing.push('CP12 standard rate');
  }

  return missing;
}

function DashboardJobRow({ job, leadingDate = false }: { job: BasicJob & { prepComplete?: boolean }; leadingDate?: boolean }) {
  const issued = isIssuedJob(job);
  const completed = isCompletedJob(job);
  const href = issued || completed ? `/jobs/${job.id}/complete` : getUpcomingJobHref(job);
  const actionLabel = issued ? 'Review & send' : completed ? 'Review' : getUpcomingJobActionLabel(job);

  const accent = needsPrep(job)
    ? 'bg-[var(--color-amber)]'
    : completed
      ? 'bg-[var(--color-blue)]'
      : 'bg-[var(--color-action)]';

  let ctaClass: string;
  if (actionLabel === 'Review & send') {
    ctaClass = 'bg-[var(--color-cta)] text-[var(--color-cta-fg)]';
  } else if (actionLabel === 'Review') {
    ctaClass = 'bg-[var(--color-action-bg)] text-[var(--color-action)]';
  } else if (actionLabel === 'Open') {
    ctaClass =
      'border-[0.5px] border-[var(--color-border-secondary)] bg-[var(--color-background-secondary)] text-[var(--color-text-secondary)]';
  } else {
    ctaClass = 'bg-[var(--color-cta)] text-[var(--color-cta-fg)]';
  }

  const leadingLabel = leadingDate
    ? formatDateShort(job.scheduled_for ?? job.created_at ?? '')
    : job.scheduled_for
      ? formatTimeShort(job.scheduled_for)
      : '';

  return (
    <article className="overflow-hidden rounded-[16px] border-[0.5px] border-[var(--color-border-tertiary)] bg-[var(--color-background-primary)]">
      <div className={`h-[3px] w-full ${accent}`} aria-hidden="true" />
      <div className="flex items-center gap-3 px-4 py-3">
        <div className="min-w-[52px] text-right text-[12px] font-normal text-[var(--color-text-tertiary)]">
          {leadingLabel || '—'}
        </div>
        <div className="h-9 w-px bg-[var(--color-border-tertiary)]" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p className="text-[11px] font-medium uppercase tracking-[0.5px] text-[var(--color-text-eyebrow)]">
            {getDashboardJobTypeLabel(job.job_type)}
          </p>
          <p className="mt-0.5 truncate text-[15px] font-medium text-[var(--color-text-primary)]">
            {job.client_name ?? job.title ?? 'Job'}
          </p>
          <p className="truncate text-[13px] font-normal text-[var(--color-text-secondary)]">{job.address}</p>
        </div>
        <Link
          href={href}
          className={`inline-flex h-8 shrink-0 items-center justify-center rounded-[16px] px-3 text-[13px] font-medium transition-colors ${ctaClass}`}
        >
          {actionLabel}
        </Link>
      </div>
    </article>
  );
}

function DetailRow({
  icon,
  text,
  tone = 'default',
}: {
  icon: ReactNode;
  text: string;
  tone?: 'default' | 'danger';
}) {
  const color = tone === 'danger' ? 'text-[var(--color-red)]' : 'text-[var(--color-text-secondary)]';
  return (
    <div className={`flex items-center gap-[7px] text-[13px] font-normal ${color}`}>
      <span className="flex h-[14px] w-[14px] shrink-0 items-center justify-center">{icon}</span>
      <span className="truncate">{text}</span>
    </div>
  );
}

/* ---------- Icons (inline SVG, currentColor) ---------- */

function PlusIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

function ChevronLeftIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m15 18-6-6 6-6" />
    </svg>
  );
}

function ChevronRightIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m9 18 6-6-6-6" />
    </svg>
  );
}

function UserIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
      <circle cx="12" cy="7" r="4" />
    </svg>
  );
}

function UsersIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
      <circle cx="9" cy="7" r="4" />
      <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
      <path d="M16 3.13a4 4 0 0 1 0 7.75" />
    </svg>
  );
}

function CalendarIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="4" width="18" height="18" rx="2" />
      <path d="M16 2v4M8 2v4M3 10h18" />
    </svg>
  );
}

function AlertTriangleIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z" />
      <path d="M12 9v4M12 17h.01" />
    </svg>
  );
}
