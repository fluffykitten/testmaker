// ─── Exam Proctor Realtime Service ───────────────────────────────────────────
// Real-time bidirectional invigilation communication via Supabase Realtime Broadcast.
// Heartbeats stay off the database; only durable audit events are persisted elsewhere.
//
// Reliability rules enforced here (see Plan/proctor_p1_p2_p3_fixes.md):
//  · presence is stamped with the receiver's clock, never the student's;
//  · sends are retried and queued until the channel is SUBSCRIBED;
//  · one student cannot flood the log (per-student sliding window);
//  · a violation is only sent on the channel it belongs to;
//  · a channel teardown only removes the session that owns it.

import { supabase } from '../lib/supabase';
import type { SecurityTierAction } from '../lib/securityTiers';
import type { RealtimeChannel } from '@supabase/supabase-js';
import {
  checkRateLimit,
  HEARTBEAT_MIN_INTERVAL_MS,
  LOG_EVENTS_PER_WINDOW,
  LOG_EVENT_WINDOW_MS,
  retryBroadcast,
  stampHeartbeatReceipt,
} from '../lib/proctorGuards';
import {
  generateProctorSigningSession,
  signProctorCommand,
  verifyProctorCommandSignature,
  type ProctorSigningSession,
  type PublicKeyLookupResult,
} from '../lib/proctorCommandAuth';

// ─── Types & Interfaces ────────────────────────────────────────────────────────

export type StudentExamStatus = 'active' | 'warning' | 'locked' | 'submitted' | 'offline';

export interface ProctorViolationSummary {
  timestamp: string;
  detail: string;
  type?: string;
}

export interface ProctorStudentState {
  studentId: string;           // Canonical candidate identifier
  studentName: string;
  candidateNumber?: string;
  candidateClass?: string;
  draftKey?: string;
  heartbeatKey?: string;
  status: StudentExamStatus;
  answeredCount: number;
  totalQuestions: number;
  currentIndex: number;
  timeLeftSeconds: number;
  violationsCount: number;
  lastViolation?: string;
  lockReason?: string;
  lockedSince?: number;
  multiMonitorDetected: boolean;
  deviceOS?: string;
  lastHeartbeat: number;       // Sender's clock (diagnostic only)
  /** Receiver's clock at receipt — the authoritative presence timestamp. */
  clientTimestamp?: number;
  recentViolations?: ProctorViolationSummary[];
  exceededMaxViolations?: boolean;
  maxViolations?: number;
  strikeCount?: number;
  currentTierName?: string;
  currentTierAction?: SecurityTierAction;
  totalPenaltySeconds?: number;
  autoSubmittedBySecurity?: boolean;
  quizCode?: string;
  quizTitle?: string;
  /** Tracks whether a submitted script reached Supabase cloud or fell back to local-only .exam */
  submissionSyncStatus?: 'idle' | 'syncing' | 'synced' | 'offline_failed';
  /** Dashboard-only: row inferred from audit events before any live heartbeat arrived. */
  auditPlaceholder?: boolean;
}

export type ProctorCommandType = 'unlock' | 'add_time' | 'force_submit' | 'announcement' | 'pardon';

export interface ProctorCommand {
  id: string;
  targetStudentId: string | 'ALL';
  targetClass?: string;        // Scopes broadcast to a specific class cohort (e.g. "X IPA 1")
  type: ProctorCommandType;
  minutes?: number;            // For 'add_time' (e.g. +5)
  message?: string;            // For 'announcement'
  timestamp: number;
  quizCode?: string;
  issuedAt?: number;
  keyId?: string;
  sig?: string;
}

export interface ProctorLogEvent {
  id: string;
  timestamp: string;
  studentId?: string;
  studentName: string;
  candidateNumber?: string;
  candidateClass?: string;
  draftKey?: string;
  heartbeatKey?: string;
  quizCode?: string;
  quizTitle?: string;
  type:
    | 'join'
    | 'blur'
    | 'tab_switch'
    | 'fullscreen_exit'
    | 'multi_monitor'
    | 'shortcut'
    | 'locked'
    | 'locked_overdue'
    | 'unlocked'
    | 'time_extended'
    | 'submitted'
    | 'announcement'
    | 'pardon'
    | 'exceeded_limit'
    | 'rate_limit';
  detail: string;
  severity: 'info' | 'warning' | 'critical';
}

function getChannelName(quizCode: string): string {
  return `exam_proctor:${quizCode.trim().toUpperCase()}`;
}

function getInboxChannelName(quizCode: string): string {
  return `exam_proctor_inbox:${quizCode.trim().toUpperCase()}`;
}

const MAX_QUEUED_PAYLOADS = 50;
let httpSendUnsupported = false;

/**
 * Sends a broadcast with bounded retries. Returns false when every attempt failed so callers
 * can decide whether the loss matters.
 */
async function sendBroadcastWithRetry(
  channel: RealtimeChannel,
  event: string,
  payload: unknown,
  maxAttempts = 3
): Promise<boolean> {
  return retryBroadcast(
    async () => {
      const status = await channel.send({ type: 'broadcast', event, payload });
      return status as 'ok' | 'timed out' | 'error';
    },
    maxAttempts
  );
}

/**
 * Sends a student-to-proctor telemetry broadcast over REST (no channel subscription required),
 * preventing O(N^2) fan-out across all seated student subscribers. Falls back to `channel.send`
 * if the Realtime server does not support `httpSend` (404).
 */
async function sendHttpBroadcastWithRetry(
  channel: RealtimeChannel,
  event: string,
  payload: unknown,
  maxAttempts = 3
): Promise<boolean> {
  return retryBroadcast(
    async () => {
      if (!httpSendUnsupported && typeof channel.httpSend === 'function') {
        try {
          const res = await channel.httpSend(event, payload);
          return res?.success ? 'ok' : 'error';
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/404|v2\.97\.0/i.test(msg)) {
            httpSendUnsupported = true;
          } else {
            throw err;
          }
        }
      }
      const status = await channel.send({ type: 'broadcast', event, payload });
      return status as 'ok' | 'timed out' | 'error';
    },
    maxAttempts
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// STUDENT SIDE HOOKS
// ═══════════════════════════════════════════════════════════════════════════════

let studentChannel: RealtimeChannel | null = null;
let studentInboxChannel: RealtimeChannel | null = null;
let studentChannelCode = '';
let studentSubscribed = false;
let activeSessionToken = '';
let currentStudentId: string = '';
let currentStudentClass: string = '';
let pendingStudentPayloads: Array<{ event: string; payload: unknown }> = [];
let studentCallbacks: StudentProctorCallbacks | null = null;
let lastStudentHeartbeatState: ProctorStudentState | null = null;
let studentReconnectTimer: ReturnType<typeof setTimeout> | null = null;
let studentSyncReplyTimer: ReturnType<typeof setTimeout> | null = null;
let studentReconnectAttempts = 0;

/** Backoff steps for rebuilding a student channel that stayed down (ms, before jitter). */
const STUDENT_RECONNECT_BACKOFF_MS = [3000, 6000, 12000, 30000];
const STUDENT_RECONNECT_JITTER_MS = 2000;

export interface StudentProctorCallbacks {
  onCommandReceived: (cmd: ProctorCommand) => void;
  onSyncRequested?: () => void;
}

function clearStudentReconnectTimer(): void {
  if (studentReconnectTimer) {
    clearTimeout(studentReconnectTimer);
    studentReconnectTimer = null;
  }
}

function clearStudentSyncReplyTimer(): void {
  if (studentSyncReplyTimer) {
    clearTimeout(studentSyncReplyTimer);
    studentSyncReplyTimer = null;
  }
}

/**
 * Watchdog for a student channel that errored, timed out, or was closed by the server.
 * realtime-js retries joins on its own; this only rebuilds the channel if it is still down
 * after the backoff delay, and only for the same sitting (token + channel identity).
 */
function scheduleStudentReconnect(failedChannel: RealtimeChannel): void {
  if (studentReconnectTimer) return;
  const tokenAtFailure = activeSessionToken;
  if (!tokenAtFailure) return;

  const step = STUDENT_RECONNECT_BACKOFF_MS[
    Math.min(studentReconnectAttempts, STUDENT_RECONNECT_BACKOFF_MS.length - 1)
  ];
  const delay = step + Math.floor(Math.random() * STUDENT_RECONNECT_JITTER_MS);

  studentReconnectTimer = setTimeout(() => {
    studentReconnectTimer = null;
    // Session ended, a newer channel exists, or the built-in rejoin already recovered.
    if (activeSessionToken !== tokenAtFailure) return;
    if (studentChannel !== failedChannel) return;
    if (studentSubscribed) return;

    studentReconnectAttempts += 1;
    try {
      supabase.removeChannel(failedChannel);
    } catch {
      // ignore teardown errors on a dead channel
    }
    studentChannel = null;
    createStudentChannel();
  }, delay);
}

/** Builds and subscribes the student channel from the current module state. */
function createStudentChannel(): RealtimeChannel | null {
  if (!studentChannelCode || !studentCallbacks) return null;
  const callbacks = studentCallbacks;

  const channel = supabase.channel(getChannelName(studentChannelCode), {
    config: { broadcast: { self: false } },
  });
  studentChannel = channel;
  studentSubscribed = false;

  // Listen for commands broadcast by teacher (verified asynchronously before execution)
  channel.on('broadcast', { event: 'proctor_cmd' }, ({ payload }) => {
    const cmd = payload as ProctorCommand;
    if (!cmd) return;

    // Check if targeted to ALL or this student
    const matchesStudent = cmd.targetStudentId === 'ALL' || cmd.targetStudentId === currentStudentId;

    // Check if targeted to a specific class
    const matchesClass =
      !cmd.targetClass ||
      (Boolean(currentStudentClass) &&
        cmd.targetClass.trim().toLowerCase() === currentStudentClass.toLowerCase());

    if (!matchesStudent || !matchesClass) return;

    const channelCode = studentChannelCode;
    void verifyProctorCommandSignature(cmd, channelCode, resolveProctorPublicKey).then((verdict) => {
      if (verdict.status === 'valid' || verdict.status === 'legacy_fallback') {
        callbacks.onCommandReceived(cmd);
      } else {
        console.warn('[proctor] dropped unverified command:', verdict.reason, cmd.type);
      }
    });
  });

  // Listen for proctor immediate state sync requests (jittered to avoid thundering herd)
  channel.on('broadcast', { event: 'proctor_sync_request' }, () => {
    clearStudentSyncReplyTimer();
    const delayMs = 250 + Math.floor(Math.random() * 4750);
    studentSyncReplyTimer = setTimeout(() => {
      studentSyncReplyTimer = null;
      callbacks.onSyncRequested?.();
    }, delayMs);
  });

  channel.subscribe((status) => {
    // Ignore callbacks from a channel that has already been replaced or torn down.
    if (studentChannel !== channel) return;

    if (status === 'SUBSCRIBED') {
      studentSubscribed = true;
      studentReconnectAttempts = 0;
      clearStudentReconnectTimer();
      flushStudentQueue();
      if (lastStudentHeartbeatState) {
        sendStudentHeartbeat(lastStudentHeartbeatState);
      }
    } else if (status === 'CLOSED' || status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
      studentSubscribed = false;
      scheduleStudentReconnect(channel);
    }
  });

  return channel;
}

function flushStudentQueue(): void {
  if (!studentChannel || !studentInboxChannel || !studentSubscribed) return;
  const inboxChannel = studentInboxChannel;
  const queue = pendingStudentPayloads;
  pendingStudentPayloads = [];
  queue.forEach(({ event, payload }) => {
    void sendHttpBroadcastWithRetry(inboxChannel, event, payload);
  });
}

function enqueueOrSendStudent(event: string, payload: unknown): void {
  if (!studentChannel || !studentInboxChannel || !studentSubscribed) {
    // Keep only the newest heartbeat: stale states are worthless and would stack up.
    if (event === 'student_heartbeat') {
      pendingStudentPayloads = pendingStudentPayloads.filter((item) => item.event !== event);
    }
    pendingStudentPayloads.push({ event, payload });
    if (pendingStudentPayloads.length > MAX_QUEUED_PAYLOADS) pendingStudentPayloads.shift();
    return;
  }
  void sendHttpBroadcastWithRetry(studentInboxChannel, event, payload);
}

const publicKeyCache = new Map<string, PublicKeyLookupResult>();

function isMissingRpcError(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  return (
    error.code === '42883' ||
    error.code === 'PGRST202' ||
    /could not find the function|does not exist/i.test(error.message || '')
  );
}

async function resolveProctorPublicKey(
  quizCode: string,
  keyId: string
): Promise<PublicKeyLookupResult> {
  const code = quizCode.trim().toUpperCase();
  const cacheKey = `${code}::${keyId}`;
  const cached = publicKeyCache.get(cacheKey);
  if (cached?.found) return cached;

  try {
    const { data, error } = await (supabase as any).rpc('get_proctor_public_key', {
      p_quiz_code: code,
      p_key_id: keyId,
    });
    if (error) {
      if (isMissingRpcError(error)) {
        return { found: false, rpcUnavailable: true };
      }
      return { found: false };
    }
    if (data?.found && data?.isActive !== false && data?.publicJwk) {
      const result: PublicKeyLookupResult = { found: true, publicJwk: data.publicJwk };
      publicKeyCache.set(cacheKey, result);
      return result;
    }
    return { found: false };
  } catch {
    return { found: false };
  }
}

/**
 * Connects a student client to the live proctor channel.
 * `sessionToken` scopes teardown to this sitting (defaults to the student id).
 */
export function joinProctorSession(
  quizCode: string,
  initialState: ProctorStudentState,
  callbacks: StudentProctorCallbacks,
  sessionToken?: string
): RealtimeChannel {
  leaveProctorSession();

  currentStudentId = initialState.studentId;
  currentStudentClass = (initialState.candidateClass || '').trim();
  activeSessionToken = sessionToken || initialState.studentId;
  studentChannelCode = quizCode.trim().toUpperCase();
  studentSubscribed = false;
  pendingStudentPayloads = [];
  studentCallbacks = callbacks;
  lastStudentHeartbeatState = initialState;
  studentReconnectAttempts = 0;

  // Unsubscribed REST-only channel for upward student -> proctor telemetry
  studentInboxChannel = supabase.channel(getInboxChannelName(studentChannelCode), {
    config: { broadcast: { self: false } },
  });

  return createStudentChannel() as RealtimeChannel;
}

/**
 * Sends a telemetry update / heartbeat to the teacher dashboard.
 */
export function sendStudentHeartbeat(state: ProctorStudentState): void {
  if (!studentChannel) return;
  lastStudentHeartbeatState = state;
  enqueueOrSendStudent('student_heartbeat', { ...state, lastHeartbeat: Date.now() });
}

/**
 * Broadcasts a security violation event to the proctor log stream.
 */
export function sendStudentViolation(
  quizCode: string,
  studentState: ProctorStudentState,
  violation: { id?: string; type: string; detail: string; severity?: 'info' | 'warning' | 'critical' }
): void {
  if (!studentChannel) return;

  const normalizedCode = (quizCode || studentState.quizCode || '').trim().toUpperCase();
  // Never leak an event onto a channel that belongs to a different sitting.
  if (studentChannelCode && normalizedCode && normalizedCode !== studentChannelCode) {
    console.warn('[proctor] violation dropped: channel/quiz mismatch', { normalizedCode, studentChannelCode });
    return;
  }

  const eventPayload: ProctorLogEvent = {
    id: violation.id || `evt-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
    timestamp: new Date().toISOString(),
    studentId: studentState.studentId,
    studentName: studentState.studentName,
    candidateNumber: studentState.candidateNumber,
    candidateClass: studentState.candidateClass,
    draftKey: studentState.draftKey,
    heartbeatKey: studentState.heartbeatKey,
    quizCode: normalizedCode || studentChannelCode,
    quizTitle: studentState.quizTitle,
    type: (violation.type as any) || 'blur',
    detail: violation.detail,
    severity: violation.severity || 'warning',
  };

  enqueueOrSendStudent('proctor_log_event', eventPayload);

  // Also update heartbeat state
  sendStudentHeartbeat({ ...studentState, quizCode: normalizedCode || studentChannelCode });
}

/**
 * Cleans up the student's realtime connection.
 * When `expectedToken` is supplied, a stale cleanup (old effect, secondary tab) will not tear
 * down a newer session that owns the channel.
 */
export function leaveProctorSession(expectedToken?: string): void {
  if (expectedToken && activeSessionToken && expectedToken !== activeSessionToken) return;
  clearStudentReconnectTimer();
  clearStudentSyncReplyTimer();
  studentReconnectAttempts = 0;
  // Clear the references first so the CLOSED callback from removeChannel is ignored.
  const channelToRemove = studentChannel;
  const inboxChannelToRemove = studentInboxChannel;
  studentChannel = null;
  studentInboxChannel = null;
  if (channelToRemove) {
    supabase.removeChannel(channelToRemove);
  }
  if (inboxChannelToRemove) {
    supabase.removeChannel(inboxChannelToRemove);
  }
  studentSubscribed = false;
  pendingStudentPayloads = [];
  studentCallbacks = null;
  lastStudentHeartbeatState = null;
  activeSessionToken = '';
  studentChannelCode = '';
  currentStudentId = '';
  currentStudentClass = '';
}

// ═══════════════════════════════════════════════════════════════════════════════
// TEACHER (PROCTOR) SIDE HOOKS
// ═══════════════════════════════════════════════════════════════════════════════

const hostChannels = new Map<string, RealtimeChannel>();
const hostInboxChannels = new Map<string, RealtimeChannel>();
const hostSubscribed = new Map<string, boolean>();
const hostInboxSubscribed = new Map<string, boolean>();
const hostSyncRequested = new Set<string>();
const pendingHostCommands = new Map<string, ProctorCommand[]>();
const lastHeartbeatAt = new Map<string, number>();
const logRateState = new Map<string, { windowStart: number; count: number; warned: boolean }>();

let hostSigningSessionPromise: Promise<ProctorSigningSession | null> | null = null;
const registeredHostKeys = new Set<string>();
const hostKeyRegPromises = new Map<string, Promise<{ registered: boolean; rpcMissing: boolean }>>();
let hostAuthErrorCallback: ((detail: string) => void) | undefined;

export interface ProctorDashboardCallbacks {
  onHeartbeat: (student: ProctorStudentState) => void;
  onLogEvent: (event: ProctorLogEvent) => void;
  onAuthError?: (detail: string) => void;
}

function getOrCreateHostSigningSession(): Promise<ProctorSigningSession | null> {
  if (!hostSigningSessionPromise) {
    hostSigningSessionPromise = generateProctorSigningSession().catch(() => null);
  }
  return hostSigningSessionPromise;
}

async function ensureHostKeyRegistered(
  code: string
): Promise<{ session: ProctorSigningSession | null; registered: boolean; rpcMissing: boolean }> {
  const session = await getOrCreateHostSigningSession();
  if (!session) return { session: null, registered: false, rpcMissing: false };

  const regKey = `${code}::${session.keyId}`;
  if (registeredHostKeys.has(regKey)) {
    return { session, registered: true, rpcMissing: false };
  }

  let inflight = hostKeyRegPromises.get(regKey);
  if (!inflight) {
    inflight = (async () => {
      try {
        const { error } = await (supabase as any).rpc('register_proctor_public_key', {
          p_quiz_code: code,
          p_key_id: session.keyId,
          p_public_jwk: session.publicJwk,
        });
        if (!error) {
          registeredHostKeys.add(regKey);
          return { registered: true, rpcMissing: false };
        }
        if (isMissingRpcError(error)) {
          return { registered: false, rpcMissing: true };
        }
        if (error.code === '42501') {
          hostAuthErrorCallback?.(error.message || 'Invigilator authentication expired');
        }
        return { registered: false, rpcMissing: false };
      } catch {
        return { registered: false, rpcMissing: false };
      }
    })();
    hostKeyRegPromises.set(regKey, inflight);
  }

  const res = await inflight;
  if (!res.registered) {
    hostKeyRegPromises.delete(regKey);
  }
  return { session, registered: res.registered, rpcMissing: res.rpcMissing };
}

async function dispatchSignedHostCommand(
  ch: RealtimeChannel,
  code: string,
  cmd: ProctorCommand
): Promise<void> {
  const { session, registered, rpcMissing } = await ensureHostKeyRegistered(code);
  if (session && registered) {
    try {
      const signed = await signProctorCommand(session, { ...cmd, quizCode: code });
      void sendBroadcastWithRetry(ch, 'proctor_cmd', signed);
      return;
    } catch {
      // fall through only if signing API itself failed in an unsupported runtime
    }
  }
  if (!rpcMissing && registered === false) {
    // Migration 023 is live or key registration was rejected due to auth — do not send unsigned command.
    console.warn('[proctor] command blocked: signing key not registered (verify teacher session)');
    return;
  }
  void sendBroadcastWithRetry(ch, 'proctor_cmd', { ...cmd, quizCode: code });
}

function flushHostQueue(code: string): void {
  const ch = hostChannels.get(code);
  const queue = pendingHostCommands.get(code);
  if (!ch || !queue || !hostSubscribed.get(code)) return;
  pendingHostCommands.set(code, []);
  queue.forEach((cmd) => {
    void dispatchSignedHostCommand(ch, code, cmd);
  });
}

function maybeRequestSync(code: string): void {
  if (hostSyncRequested.has(code)) return;
  if (!hostSubscribed.get(code) || !hostInboxSubscribed.get(code)) return;
  const cmdCh = hostChannels.get(code);
  if (!cmdCh) return;
  hostSyncRequested.add(code);
  void sendBroadcastWithRetry(cmdCh, 'proctor_sync_request', { requestedAt: Date.now() });
}

/**
 * Connects the teacher dashboard to receive live student telemetry across multiple quizzes.
 */
export function subscribeMultiProctorDashboard(
  quizCodes: string[],
  callbacks: ProctorDashboardCallbacks
): void {
  destroyProctorSession();
  hostAuthErrorCallback = callbacks.onAuthError;

  const normalizedCodes = Array.from(
    new Set(quizCodes.map((c) => c.trim().toUpperCase()).filter(Boolean))
  );

  normalizedCodes.forEach((code) => {
    void ensureHostKeyRegistered(code);

    const handleHeartbeatPayload = (payload: unknown) => {
      const student = payload as ProctorStudentState;
      const receivedAt = Date.now();
      const key = `${code}::${student.studentId}`;

      // One student's client cannot drown the dashboard in beats. State changes still pass.
      const previous = lastHeartbeatAt.get(key);
      const isStateChange = student.status === 'submitted' || student.status === 'locked';
      if (
        previous !== undefined &&
        !isStateChange &&
        receivedAt - previous < HEARTBEAT_MIN_INTERVAL_MS
      ) {
        return;
      }
      lastHeartbeatAt.set(key, receivedAt);

      callbacks.onHeartbeat({
        ...stampHeartbeatReceipt(student, receivedAt),
        quizCode: (student.quizCode || code).toUpperCase(),
      });
    };

    const handleLogEventPayload = (payload: unknown) => {
      const logEvent = payload as ProctorLogEvent;
      const rateKey = `${code}::${(logEvent.studentName || '').toLowerCase()}|${(logEvent.candidateNumber || '').toLowerCase()}`;
      const decision = checkRateLimit(logRateState, rateKey, Date.now(), LOG_EVENTS_PER_WINDOW, LOG_EVENT_WINDOW_MS);

      if (!decision.allowed) {
        if (decision.warn) {
          callbacks.onLogEvent({
            id: `rate_${Date.now()}`,
            timestamp: new Date().toISOString(),
            studentName: logEvent.studentName,
            candidateNumber: logEvent.candidateNumber,
            quizCode: code,
            quizTitle: logEvent.quizTitle,
            type: 'rate_limit',
            detail: 'Telemetry rate limit exceeded for this candidate — throttling noisy event stream',
            severity: 'warning',
          });
        }
        return;
      }

      callbacks.onLogEvent({
        ...logEvent,
        quizCode: (logEvent.quizCode || code).toUpperCase(),
      });
    };

    // 1. Primary teacher-only inbox channel (students send via httpSend without subscribing)
    const inboxChannelName = getInboxChannelName(code);
    const inboxCh = supabase.channel(inboxChannelName, {
      config: { broadcast: { self: false } },
    });

    inboxCh.on('broadcast', { event: 'student_heartbeat' }, ({ payload }) => {
      handleHeartbeatPayload(payload);
    });
    inboxCh.on('broadcast', { event: 'proctor_log_event' }, ({ payload }) => {
      handleLogEventPayload(payload);
    });

    inboxCh.subscribe((status) => {
      if (hostInboxChannels.get(code) !== inboxCh) return;
      if (status === 'SUBSCRIBED') {
        hostInboxSubscribed.set(code, true);
        maybeRequestSync(code);
      } else {
        hostInboxSubscribed.set(code, false);
      }
    });

    hostInboxChannels.set(code, inboxCh);

    // 2. Command channel (proctor_cmd + proctor_sync_request downward; also listens for legacy student clients)
    const channelName = getChannelName(code);
    const ch = supabase.channel(channelName, {
      config: { broadcast: { self: false } },
    });

    ch.on('broadcast', { event: 'student_heartbeat' }, ({ payload }) => {
      handleHeartbeatPayload(payload);
    });

    ch.on('broadcast', { event: 'proctor_log_event' }, ({ payload }) => {
      handleLogEventPayload(payload);
    });

    ch.subscribe((status) => {
      if (hostChannels.get(code) !== ch) return;
      if (status === 'SUBSCRIBED') {
        hostSubscribed.set(code, true);
        flushHostQueue(code);
        maybeRequestSync(code);
      } else {
        hostSubscribed.set(code, false);
      }
    });

    hostChannels.set(code, ch);
  });
}

/**
 * Connects the teacher dashboard to receive live student telemetry for a single quiz.
 */
export function subscribeProctorDashboard(
  quizCode: string,
  callbacks: ProctorDashboardCallbacks
): RealtimeChannel | null {
  subscribeMultiProctorDashboard([quizCode], callbacks);
  return hostChannels.get(quizCode.trim().toUpperCase()) ?? null;
}

/**
 * Broadcasts an invigilator command (unlock, add_time, force submit, announcement) to students on a specific quiz channel.
 * Commands issued before the host channel is SUBSCRIBED are queued and flushed on connect.
 */
export function sendProctorCommand(
  quizCode: string,
  targetStudentId: string | 'ALL',
  type: ProctorCommandType,
  options?: { minutes?: number; message?: string; targetClass?: string }
): void {
  const code = quizCode.trim().toUpperCase();
  const ch = hostChannels.get(code);
  if (!ch) return;

  const cmd: ProctorCommand = {
    id: `cmd-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
    targetStudentId,
    targetClass: options?.targetClass,
    type,
    minutes: options?.minutes,
    message: options?.message,
    timestamp: Date.now(),
  };

  if (!hostSubscribed.get(code)) {
    const queue = pendingHostCommands.get(code) ?? [];
    queue.push(cmd);
    if (queue.length > MAX_QUEUED_PAYLOADS) queue.shift();
    pendingHostCommands.set(code, queue);
    return;
  }

  void dispatchSignedHostCommand(ch, code, cmd);
}

/**
 * Closes all active teacher proctor dashboard channels.
 */
export function destroyProctorSession(): void {
  hostChannels.forEach((ch) => {
    supabase.removeChannel(ch);
  });
  hostInboxChannels.forEach((ch) => {
    supabase.removeChannel(ch);
  });
  hostChannels.clear();
  hostInboxChannels.clear();
  hostSubscribed.clear();
  hostInboxSubscribed.clear();
  hostSyncRequested.clear();
  pendingHostCommands.clear();
  lastHeartbeatAt.clear();
  logRateState.clear();
  registeredHostKeys.clear();
  hostKeyRegPromises.clear();
  hostAuthErrorCallback = undefined;
}
