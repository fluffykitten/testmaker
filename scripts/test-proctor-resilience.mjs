// Deterministic runtime integration test for student proctor auto-reconnect,
// session-token teardown, heartbeat coalescing, and audit backfill tripwires.
//
//   node --import ./scripts/register-ts.mjs scripts/test-proctor-resilience.mjs
import fs from 'node:fs';
import { supabase } from '../src/lib/supabase.ts';
import {
  joinProctorSession,
  sendStudentHeartbeat,
  leaveProctorSession,
} from '../src/services/examProctorRealtimeService.ts';

let passed = 0;
let failed = 0;

function check(name, condition, detail = '') {
  if (condition) {
    passed++;
    console.log(`PASS  ${name}`);
  } else {
    failed++;
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

// Deterministic fake timer controller so 3000ms+ backoff steps execute instantaneously.
function createFakeTimers() {
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  let now = 0;
  let nextId = 1;
  const tasks = new Map();

  globalThis.setTimeout = (fn, delay = 0, ...args) => {
    const id = nextId++;
    tasks.set(id, { id, fn, args, runAt: now + Math.max(0, Number(delay) || 0) });
    return id;
  };
  globalThis.clearTimeout = (id) => {
    tasks.delete(id);
  };

  return {
    tick(ms) {
      const target = now + ms;
      while (true) {
        let earliest = null;
        for (const t of tasks.values()) {
          if (t.runAt <= target && (!earliest || t.runAt < earliest.runAt)) {
            earliest = t;
          }
        }
        if (!earliest) break;
        tasks.delete(earliest.id);
        now = earliest.runAt;
        earliest.fn(...earliest.args);
      }
      now = target;
    },
    pendingCount() {
      return tasks.size;
    },
    restore() {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
      tasks.clear();
    },
  };
}

// Stub Math.random -> 0 so jittered delays resolve at exact base backoff (3000ms, 6000ms, ...).
const origRandom = Math.random;
Math.random = () => 0;

// Stub supabase.channel and supabase.removeChannel on the shared singleton.
const createdChannels = [];
const removedChannels = [];
const origChannel = supabase.channel.bind(supabase);
const origRemoveChannel = supabase.removeChannel.bind(supabase);

supabase.channel = (name, opts) => {
  const ch = {
    name,
    opts,
    handlers: [],
    subscribeCb: null,
    sent: [],
    on(type, filter, cb) {
      this.handlers.push({ type, filter, cb });
      return this;
    },
    subscribe(cb) {
      this.subscribeCb = cb;
      return this;
    },
    async send(msg) {
      this.sent.push(msg);
      return 'ok';
    },
    triggerStatus(status) {
      this.subscribeCb?.(status);
    },
  };
  createdChannels.push(ch);
  return ch;
};

supabase.removeChannel = async (ch) => {
  removedChannels.push(ch);
  return 'ok';
};

const timers = createFakeTimers();

const baseState = {
  studentId: 'stu-test-1',
  studentName: 'Test Student',
  candidateNumber: '001',
  candidateClass: '10A',
  status: 'active',
  answeredCount: 0,
  totalQuestions: 20,
  currentIndex: 1,
  timeLeftSeconds: 1800,
  violationsCount: 0,
  multiMonitorDetected: false,
  lastHeartbeat: 1000,
  quizCode: 'TEST-101',
};

try {
  // Test 1: Initial subscribe & initial heartbeat
  joinProctorSession(
    'TEST-101',
    baseState,
    { onCommandReceived: () => {} },
    'session-tok-1'
  );
  check('T1: joinProctorSession creates canonical channel', createdChannels.length === 1 && createdChannels[0].name === 'exam_proctor:TEST-101');

  const ch1 = createdChannels[0];
  ch1.triggerStatus('SUBSCRIBED');
  await Promise.resolve();
  check(
    'T1: SUBSCRIBED emits initial student_heartbeat',
    ch1.sent.length === 1 &&
      ch1.sent[0].event === 'student_heartbeat' &&
      ch1.sent[0].payload.answeredCount === 0,
    JSON.stringify(ch1.sent)
  );

  // Test 2: CHANNEL_ERROR -> backoff -> rebuild -> flush queued & resend latest state
  const updatedState = { ...baseState, answeredCount: 5, currentIndex: 6 };
  sendStudentHeartbeat(updatedState);
  await Promise.resolve();
  check('T2: live sendStudentHeartbeat updates ch1 (2nd message)', ch1.sent.length === 2);

  ch1.triggerStatus('CHANNEL_ERROR');

  // Queue another heartbeat while disconnected (must be coalesced and flushed on reconnect)
  const queuedWhileDown = { ...baseState, answeredCount: 7, currentIndex: 8 };
  sendStudentHeartbeat(queuedWhileDown);

  timers.tick(2999);
  check('T2: no reconnect channel created before 3000ms backoff', createdChannels.length === 1);

  timers.tick(1);
  check(
    'T2: CHANNEL_ERROR removes failed channel and creates ch2 after 3000ms backoff',
    removedChannels.includes(ch1) && createdChannels.length === 2,
    `created=${createdChannels.length}, removed=${removedChannels.length}`
  );

  const ch2 = createdChannels[1];
  ch2.triggerStatus('SUBSCRIBED');
  await Promise.resolve();
  const ch2Heartbeats = ch2.sent.filter((m) => m.event === 'student_heartbeat');
  check(
    'T2: SUBSCRIBED on ch2 delivers latest answeredCount=7 state',
    ch2Heartbeats.length >= 1 && ch2Heartbeats.every((m) => m.payload.answeredCount === 7),
    JSON.stringify(ch2Heartbeats)
  );

  // Test 3: TIMED_OUT triggers reconnect on ch2 (reset counter was 0 after ch2 SUBSCRIBED)
  ch2.triggerStatus('TIMED_OUT');
  timers.tick(3000);
  check(
    'T3: TIMED_OUT schedules reconnect and creates ch3',
    removedChannels.includes(ch2) && createdChannels.length === 3
  );

  // Test 4 & 5: Scoped token protection + leaveProctorSession cancels pending reconnect
  const ch3 = createdChannels[2];
  ch3.triggerStatus('SUBSCRIBED');
  await Promise.resolve();

  leaveProctorSession('wrong-token');
  check('T5: leaveProctorSession with wrong token preserves ch3', !removedChannels.includes(ch3));

  ch3.triggerStatus('CHANNEL_ERROR');
  leaveProctorSession('session-tok-1');
  timers.tick(35000);
  check(
    'T4: leaveProctorSession with owning token cancels pending reconnect timer',
    removedChannels.includes(ch3) && createdChannels.length === 3,
    `created=${createdChannels.length}`
  );
} finally {
  timers.restore();
  Math.random = origRandom;
  supabase.channel = origChannel;
  supabase.removeChannel = origRemoveChannel;
}

// Test 6: Source tripwires for progress heartbeat coalescing & audit backfill
{
  const runnerSrc = fs.readFileSync('src/pages/StudentQuizRunner.tsx', 'utf8');
  const modalSrc = fs.readFileSync('src/components/LiveInvigilatorModal.tsx', 'utf8');

  check(
    'T6: StudentQuizRunner separates coalesced PROGRESS_HEARTBEAT_MIN_GAP_MS progress timer from 400ms urgent reactive heartbeat',
    runnerSrc.includes('PROGRESS_HEARTBEAT_MIN_GAP_MS') && runnerSrc.includes('progressHeartbeatTimerRef')
  );
  check(
    'T6: LiveInvigilatorModal wires buildAuditPresenceRows with auditPlaceholder=true and periodic syncAuditTrail',
    modalSrc.includes('buildAuditPresenceRows') &&
      modalSrc.includes('auditPlaceholder: true') &&
      modalSrc.includes('syncAuditTrail')
  );
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
