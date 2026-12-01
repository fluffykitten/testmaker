/**
 * Pure proctoring guards (no DOM, no Supabase, no React).
 *
 * These encode the trust rules the live invigilator depends on:
 *  - a teacher command is only applied when its type is known and its numbers are sane;
 *  - dashboard telemetry is clamped, and strikes never move backwards without a pardon;
 *  - one student's noisy client cannot flood the global event log.
 *
 * Kept pure so scripts/test-proctor-p1-p2-p3.mjs can exercise them in Node.
 */

export type ProctorCommandTypeName = 'unlock' | 'add_time' | 'force_submit' | 'announcement' | 'pardon';

const ALLOWED_COMMANDS: ReadonlySet<string> = new Set<ProctorCommandTypeName>([
  'unlock',
  'add_time',
  'force_submit',
  'announcement',
  'pardon',
]);

/** Max characters accepted in an invigilator announcement. */
export const MAX_ANNOUNCEMENT_CHARS = 500;
/** Bounds for an add_time grant, in whole minutes. */
export const MIN_ADD_TIME_MINUTES = 1;
export const MAX_ADD_TIME_MINUTES = 120;

export function isAllowedProctorCommand(type: unknown): type is ProctorCommandTypeName {
  return typeof type === 'string' && ALLOWED_COMMANDS.has(type);
}

/** Clamps an invigilator's add_time request: finite, integer, 1–120 minutes (default 5). */
export function clampAddTimeMinutes(value: unknown, fallback = 5): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(MIN_ADD_TIME_MINUTES, Math.min(MAX_ADD_TIME_MINUTES, Math.round(parsed)));
}

export function sanitizeAnnouncement(message: unknown): string {
  return String(message ?? '').slice(0, MAX_ANNOUNCEMENT_CHARS);
}

export interface TelemetryBounds {
  answeredCount: number;
  totalQuestions: number;
  timeLeftSeconds: number;
  violationsCount: number;
  currentIndex: number;
}

const clampInt = (value: unknown, min: number, max: number, fallback = 0): number => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.round(parsed)));
};

/**
 * Clamps student-reported telemetry into a plausible range.
 * `totalQuestions` drives the answeredCount ceiling; `maxTimeSeconds` bounds the clock.
 */
export function clampTelemetry(
  incoming: Partial<TelemetryBounds>,
  totalQuestions: number,
  maxTimeSeconds = 86_400
): TelemetryBounds {
  const total = Math.max(1, Math.round(Number(totalQuestions) || 1));
  return {
    answeredCount: clampInt(incoming.answeredCount, 0, total),
    totalQuestions: total,
    timeLeftSeconds: clampInt(incoming.timeLeftSeconds, 0, maxTimeSeconds),
    violationsCount: clampInt(incoming.violationsCount, 0, 10_000),
    currentIndex: clampInt(incoming.currentIndex, 0, total),
  };
}

export interface SubmissionProgressItem {
  studentAnswer?: unknown;
  subQuestionResults?: Array<{ studentAnswer?: unknown }>;
}

/**
 * Checks whether a persisted student answer contains a real response rather than
 * an empty string, empty container, or JSON map of empty table/cloze fields.
 */
export function hasNonEmptyProctorAnswer(val: unknown): boolean {
  if (val === null || val === undefined) return false;
  if (typeof val === 'number') return Number.isFinite(val);
  if (typeof val === 'boolean') return true;
  if (Array.isArray(val)) return val.some((item) => hasNonEmptyProctorAnswer(item));
  if (typeof val === 'object') {
    return Object.values(val as Record<string, unknown>).some((item) =>
      hasNonEmptyProctorAnswer(item)
    );
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return false;
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed !== null && typeof parsed === 'object') {
          return hasNonEmptyProctorAnswer(parsed);
        }
      } catch {
        // Non-JSON text starting with a brace (e.g. set/math notation) counts as answered.
        return true;
      }
    }
    return true;
  }
  return false;
}

/**
 * Computes answeredCount and totalQuestions from a stored submission at sub-question
 * granularity so submitted totals match live heartbeat telemetry and skip blanks.
 */
export function computeSubmissionProgress(
  submission: { questionResults?: SubmissionProgressItem[] } | null | undefined,
  fallbackQuestionCount = 1
): { answeredCount: number; totalQuestions: number } {
  const qResults = Array.isArray(submission?.questionResults) ? submission.questionResults : [];
  const leafAnswers: unknown[] = [];

  for (const q of qResults) {
    if (Array.isArray(q?.subQuestionResults) && q.subQuestionResults.length > 0) {
      for (const sub of q.subQuestionResults) {
        leafAnswers.push(sub?.studentAnswer);
      }
    } else {
      leafAnswers.push(q?.studentAnswer);
    }
  }

  const totalQuestions = Math.max(
    1,
    leafAnswers.length || Math.round(Number(fallbackQuestionCount) || 1)
  );
  const answeredCount = Math.min(
    totalQuestions,
    leafAnswers.filter((ans) => hasNonEmptyProctorAnswer(ans)).length
  );

  return { answeredCount, totalQuestions };
}

/**
 * Converts answered/total progress into a percentage strictly clamped to [0, 100].
 */
export function clampProgressPercent(answeredCount: number, totalQuestions: number): number {
  if (!Number.isFinite(totalQuestions) || totalQuestions <= 0) return 0;
  if (!Number.isFinite(answeredCount) || answeredCount <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((answeredCount / totalQuestions) * 100)));
}

/**
 * Strike counts must never fall on the invigilator's screen without a pardon, otherwise a
 * reloaded or tampered student client can erase its own record.
 */
export function highWaterViolations(previous: number | undefined, incoming: number | undefined, pardoned: boolean): number {
  const prev = Number.isFinite(previous as number) ? Math.max(0, Math.round(previous as number)) : 0;
  const next = Number.isFinite(incoming as number) ? Math.max(0, Math.round(incoming as number)) : 0;
  if (pardoned) return next;
  return Math.max(prev, next);
}

export interface RateLimitDecision {
  allowed: boolean;
  /** True only on the first rejection of a window, so callers emit one notice, not one per drop. */
  warn: boolean;
}

/**
 * Sliding-window counter per key. Pure: the caller owns the state map.
 * Old windows (older than windowMs) reset automatically.
 */
export function checkRateLimit(
  state: Map<string, { windowStart: number; count: number; warned: boolean }>,
  key: string,
  now: number,
  maxPerWindow: number,
  windowMs: number
): RateLimitDecision {
  const entry = state.get(key);
  if (!entry || now - entry.windowStart >= windowMs) {
    state.set(key, { windowStart: now, count: 1, warned: false });
    return { allowed: true, warn: false };
  }
  if (entry.count < maxPerWindow) {
    entry.count += 1;
    return { allowed: true, warn: false };
  }
  const warn = !entry.warned;
  entry.warned = true;
  return { allowed: false, warn };
}

/** Heartbeats from the same student closer than this are ignored (state changes bypass it). */
export const HEARTBEAT_MIN_INTERVAL_MS = 1000;
/** Log events accepted per student per window. */
export const LOG_EVENTS_PER_WINDOW = 5;
/** Log-event rate-limit window. */
export const LOG_EVENT_WINDOW_MS = 10_000;

/** Keeps the last N violations so a long exam does not inflate every heartbeat payload. */
export function recentViolationsSlice<T>(violations: T[], includeFullHistory: boolean, max = 5): T[] {
  if (includeFullHistory) return violations;
  return violations.slice(-max);
}

/**
 * Stamps a heartbeat with the receiver's clock. The sender's `lastHeartbeat` is kept only as
 * `clientTimestamp` for drift diagnostics — presence must never depend on the student's clock.
 */
export function stampHeartbeatReceipt<T extends { lastHeartbeat: number }>(
  state: T,
  receivedAt: number
): T & { clientTimestamp: number } {
  return { ...state, clientTimestamp: state.lastHeartbeat, lastHeartbeat: receivedAt };
}

/** Claims a command id; false when it is missing or was already applied. */
export function claimCommandId(executed: Set<string>, id: string | undefined): boolean {
  if (!id || executed.has(id)) return false;
  executed.add(id);
  return true;
}

/** Merges remote and local audit events by id, newest first, capped. */
export function mergeAuditEvents<T extends { id: string; createdAt: string }>(
  remote: T[],
  local: T[],
  limit = 250
): T[] {
  const byId = new Map<string, T>();
  [...remote, ...local].forEach((event) => {
    if (!byId.has(event.id)) byId.set(event.id, event);
  });
  return [...byId.values()]
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    .slice(0, limit);
}

/**
 * Retries a broadcast up to `maxAttempts`, treating anything other than 'ok' as failure.
 * `send` is injected so the retry policy is testable without a Supabase channel.
 */
export async function retryBroadcast(
  send: () => Promise<'ok' | 'timed out' | 'error'>,
  maxAttempts = 3,
  wait: (attempt: number) => Promise<void> = (attempt) => new Promise((r) => setTimeout(r, 400 * attempt))
): Promise<boolean> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      if ((await send()) === 'ok') return true;
    } catch {
      // treat as a failed attempt
    }
    if (attempt < maxAttempts) await wait(attempt);
  }
  return false;
}

/**
 * First-seen session proof binding (`VULN-P3-10`).
 * Once a canonical candidate row (`fallbackBindingKey`, e.g. `QUIZ::canonicalId`) or
 * `draftKey` presents a SHA-256 `heartbeatKey`, subsequent heartbeats/log events for
 * that candidate MUST present the matching `heartbeatKey`. Un-keyed legacy clients are
 * accepted only before any proof key has been bound for that candidate.
 */
export function verifyAndBindStudentHeartbeatProof(
  boundKeys: Record<string, string>,
  fallbackBindingKey: string,
  incoming: { heartbeatKey?: string; draftKey?: string }
): { accepted: boolean; reason?: string; bindingKey: string } {
  const primaryKey = (fallbackBindingKey || '').trim();
  const draftKey = (incoming.draftKey || '').trim();
  const bindingKey = primaryKey || draftKey;
  if (!bindingKey) return { accepted: true, bindingKey: '' };

  const incomingKey = (incoming.heartbeatKey || '').trim();
  const bound = (primaryKey ? boundKeys[primaryKey] : undefined) || (draftKey ? boundKeys[draftKey] : undefined);

  if (bound) {
    if (!incomingKey) {
      return { accepted: false, reason: 'missing_heartbeat_key', bindingKey };
    }
    if (incomingKey !== bound) {
      return { accepted: false, reason: 'mismatched_heartbeat_key', bindingKey };
    }
    return { accepted: true, bindingKey };
  }

  if (incomingKey) {
    if (primaryKey) boundKeys[primaryKey] = incomingKey;
    if (draftKey) boundKeys[draftKey] = incomingKey;
  }
  return { accepted: true, bindingKey };
}

/** Minimal audit-event shape needed to infer that a candidate is sitting an exam. */
export interface AuditPresenceEvent {
  quizCode: string;
  studentId: string;
  studentName: string;
  candidateNumber?: string;
  candidateClass?: string;
  eventType: string;
  severity: string;
  detail: string;
  actor: string;
  createdAt: string;
}

export interface AuditPresenceRow {
  compositeKey: string;
  studentId: string;
  studentName: string;
  candidateNumber?: string;
  candidateClass?: string;
  quizCode: string;
  lastEventAtMs: number;
  violationsCount: number;
  lastViolation?: string;
}

/** How far back a student audit event still counts as evidence of an in-progress sitting. */
export const AUDIT_PRESENCE_MAX_AGE_MS = 4 * 60 * 60 * 1000;

/**
 * Derives one presence row per candidate from durable audit events, for students whose live
 * WebSocket never reached the dashboard. Only student-authored events inside the monitored
 * codes and the age window count; candidates with a `submitted` event are skipped because the
 * submissions backfill owns those rows.
 */
export function buildAuditPresenceRows(
  events: AuditPresenceEvent[],
  monitoredCodes: string[],
  resolveCanonicalId: (event: AuditPresenceEvent) => string,
  nowMs: number,
  maxAgeMs: number = AUDIT_PRESENCE_MAX_AGE_MS
): AuditPresenceRow[] {
  const codes = new Set(monitoredCodes.map((code) => code.trim().toUpperCase()).filter(Boolean));
  const rows = new Map<string, AuditPresenceRow>();
  const submittedKeys = new Set<string>();

  for (const event of events) {
    if (event.actor !== 'student') continue;
    const quizCode = (event.quizCode || '').trim().toUpperCase();
    if (!quizCode || !codes.has(quizCode)) continue;

    const atMs = new Date(event.createdAt).getTime();
    if (!Number.isFinite(atMs) || nowMs - atMs > maxAgeMs) continue;

    const canonicalId = resolveCanonicalId(event);
    if (!canonicalId) continue;
    const compositeKey = `${quizCode}::${canonicalId}`;

    if (event.eventType === 'submitted') {
      submittedKeys.add(compositeKey);
      continue;
    }

    const isViolation = event.severity !== 'info';
    const existing = rows.get(compositeKey);
    if (!existing) {
      rows.set(compositeKey, {
        compositeKey,
        studentId: canonicalId,
        studentName: event.studentName,
        candidateNumber: event.candidateNumber,
        candidateClass: event.candidateClass,
        quizCode,
        lastEventAtMs: atMs,
        violationsCount: isViolation ? 1 : 0,
        lastViolation: isViolation ? event.detail : undefined,
      });
      continue;
    }

    if (isViolation) existing.violationsCount += 1;
    if (atMs > existing.lastEventAtMs) {
      existing.lastEventAtMs = atMs;
      if (isViolation) existing.lastViolation = event.detail;
    }
  }

  return Array.from(rows.values()).filter((row) => !submittedKeys.has(row.compositeKey));
}
