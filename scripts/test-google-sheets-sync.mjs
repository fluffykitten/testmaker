import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  buildGradebookRows,
  buildManagedRangeA1,
  buildManagedSheetTabTitle,
  columnIndexToLetter,
  extractSpreadsheetId,
  GRADEBOOK_HEADERS,
} from '../src/lib/googleSheetsSyncUtils.ts';

let passed = 0;
function check(name, condition, detail = '') {
  if (condition) {
    passed++;
    console.log(`PASS  ${name}`);
  } else {
    console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
    process.exit(1);
  }
}

// 1. Spreadsheet ID extraction
check(
  'GS-1: extractSpreadsheetId parses full Google Sheets URLs and raw IDs',
  extractSpreadsheetId('https://docs.google.com/spreadsheets/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit#gid=0') ===
    '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms' &&
    extractSpreadsheetId('1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms') ===
      '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms' &&
    extractSpreadsheetId('https://example.com/not-a-sheet') === null
);

// 2. Tab title sanitization & prefix handling
check(
  'GS-2: buildManagedSheetTabTitle sanitizes forbidden chars and respects tabPrefix',
  buildManagedSheetTabTitle('Executive Gradebook', 'G12: [English] / Test?') ===
    'G12 English Test - Executive Gradebook' &&
    buildManagedSheetTabTitle('Executive Gradebook', '').length === 'Executive Gradebook'.length &&
    buildManagedSheetTabTitle('Executive Gradebook', 'X'.repeat(120)).length <= 100
);

// 3. Column letters & bounded managed range (preserving custom teacher columns O+)
check(
  'GS-3: columnIndexToLetter & buildManagedRangeA1 cap writes to A1:N without touching O+',
  columnIndexToLetter(1) === 'A' &&
    columnIndexToLetter(14) === 'N' &&
    columnIndexToLetter(27) === 'AA' &&
    buildManagedRangeA1("G12's Gradebook", GRADEBOOK_HEADERS.length) === "'G12''s Gradebook'!A1:N"
);

// 4. Executive Gradebook row builder (sorting, teacher adjustments, custom thresholds)
const sampleSubs = [
  {
    id: 'sub-b',
    quizId: 'q1',
    quizCode: 'ENG-1',
    quizTitle: 'English Exam',
    subject: 'English',
    studentName: 'Budi Santoso',
    studentClass: '12A',
    candidateNumber: '02',
    submittedAt: '2026-12-07T08:00:00.000Z',
    durationSeconds: 1800,
    score: 68,
    totalMarks: 80,
    percentage: 85,
    teacherAdjustedMarks: 2,
    violationsCount: 1,
    proctoringLogs: [],
    rawAnswers: {},
    questionResults: [],
    topicBreakdown: {},
    status: 'graded',
  },
  {
    id: 'sub-a',
    quizId: 'q1',
    quizCode: 'ENG-1',
    quizTitle: 'English Exam',
    subject: 'English',
    studentName: 'Ani Wijaya',
    studentClass: '12A',
    candidateNumber: '01',
    submittedAt: '2026-12-07T08:05:00.000Z',
    durationSeconds: 1700,
    score: 76,
    totalMarks: 80,
    percentage: 95,
    teacherAdjustedMarks: 0,
    violationsCount: 0,
    proctoringLogs: [],
    rawAnswers: {},
    questionResults: [],
    topicBreakdown: {},
    status: 'published',
  },
];

const rows = buildGradebookRows(sampleSubs);
check(
  'GS-4: buildGradebookRows produces 14-col header + sorted candidate rows with grades & adjustments',
  rows.length === 3 &&
    rows[0].length === 14 &&
    rows[1][1] === 'Ani Wijaya' &&
    rows[1][8] === 'A*' &&
    rows[2][1] === 'Budi Santoso' &&
    rows[2][8] === 'A' &&
    rows[2][9] === 2,
  JSON.stringify(rows)
);

// 5. Architecture & security tripwires across Migration 041, Edge Function & UI
const migSrc = fs.readFileSync('supabase/migrations/041_google_sheets_live_sync.sql', 'utf8');
const fnSrc = fs.readFileSync('supabase/functions/sync-google-sheet/index.ts', 'utf8');
const modalSrc = fs.readFileSync('src/components/QuizResultsModal.tsx', 'utf8');

check(
  'GS-5: Migration 041 sets teacher RLS and INSERT/UPDATE/DELETE dirty-queue trigger on quiz_submissions',
  migSrc.includes('CREATE TABLE IF NOT EXISTS public.quiz_sheet_links') &&
    migSrc.includes('public.is_authenticated_teacher()') &&
    migSrc.includes('AFTER INSERT OR UPDATE OR DELETE') &&
    migSrc.includes('ON public.quiz_submissions')
);

check(
  'GS-6: Edge Function handles get_bot_email, test_connection, sync_quiz, flush_dirty, and managed batchClear',
  fnSrc.includes('GOOGLE_SHEETS_SERVICE_ACCOUNT_JSON') &&
    fnSrc.includes('"get_bot_email"') &&
    fnSrc.includes('"test_connection"') &&
    fnSrc.includes('"sync_quiz"') &&
    fnSrc.includes('"flush_dirty"') &&
    fnSrc.includes('values:batchClear') &&
    fnSrc.includes('values:batchUpdate')
);

check(
  'GS-7: QuizResultsModal integrates GoogleSheetsSyncModal & sheet status indicator',
  modalSrc.includes('GoogleSheetsSyncModal') &&
    modalSrc.includes('getQuizSheetLink') &&
    modalSrc.includes('Google Sheets')
);

assert.equal(passed, 7);
console.log(`\n🎉 All ${passed} Google Sheets Live Sync tests passed!`);
