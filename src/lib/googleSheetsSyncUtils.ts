import type { StudentSubmission } from '../services/quizSubmissionService';
import {
  deriveGradeFromPercentage,
  type GradeThresholds,
} from '../utils/gradeThresholdUtils';
import { roundMark } from '../utils/markFormatUtils';

export interface QuizSheetSyncTabs {
  gradebook: boolean;
  itemAnalysis: boolean;
  responseMatrix: boolean;
  writtenResponses: boolean;
  proctoringLog: boolean;
}

export const DEFAULT_SHEET_SYNC_TABS: QuizSheetSyncTabs = {
  gradebook: true,
  itemAnalysis: false,
  responseMatrix: false,
  writtenResponses: false,
  proctoringLog: false,
};

export interface QuizSheetLink {
  id: string;
  quizId: string;
  quizCode: string;
  spreadsheetId: string;
  spreadsheetUrl: string;
  tabPrefix: string;
  syncTabs: QuizSheetSyncTabs;
  enabled: boolean;
  needsSync: boolean;
  lastDirtyAt: string | null;
  lastSyncedAt: string | null;
  lastSyncedRowCount: number | null;
  lastError: string | null;
  createdAt?: string;
  updatedAt?: string;
}

/**
 * Extracts a Google Spreadsheet ID from either a full sheets.google.com URL or a raw 20+ char ID.
 */
export function extractSpreadsheetId(input: string): string | null {
  const trimmed = (input || '').trim();
  if (!trimmed) return null;

  const urlMatch = trimmed.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]{15,})/);
  if (urlMatch?.[1]) return urlMatch[1];

  const rawMatch = trimmed.match(/^[a-zA-Z0-9-_]{20,}$/);
  if (rawMatch) return trimmed;

  return null;
}

/**
 * Normalizes a spreadsheet URL for direct "Open Sheet" navigation.
 */
export function normalizeSpreadsheetUrl(input: string, spreadsheetId: string): string {
  const trimmed = (input || '').trim();
  if (/^https:\/\/docs\.google\.com\/spreadsheets\/d\//i.test(trimmed)) {
    return trimmed;
  }
  return `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`;
}

/**
 * Builds a valid Google Sheets tab title (strips forbidden `: \ / ? * [ ]` and clamps to 100 chars).
 */
export function buildManagedSheetTabTitle(baseTitle: string, tabPrefix = ''): string {
  const cleanPrefix = (tabPrefix || '')
    .replace(/[:\\/?*[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const cleanBase = (baseTitle || 'Sheet')
    .replace(/[:\\/?*[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const combined = cleanPrefix ? `${cleanPrefix} - ${cleanBase}` : cleanBase;
  return (combined || 'Sheet').slice(0, 100).trim();
}

/**
 * Converts a 1-based column count (1 = A, 14 = N, 27 = AA) into a spreadsheet column letter.
 */
export function columnIndexToLetter(colCount: number): string {
  let n = Math.max(1, Math.floor(colCount));
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

/**
 * Builds an unbounded vertical A1 range limited strictly to TestMaker's managed columns
 * so teacher formula columns to the right are never cleared or overwritten.
 */
export function buildManagedRangeA1(tabTitle: string, colCount: number): string {
  const escaped = `'${String(tabTitle).replace(/'/g, "''")}'`;
  return `${escaped}!A1:${columnIndexToLetter(colCount)}`;
}

export const GRADEBOOK_HEADERS = [
  '#',
  'Student Name',
  'Class',
  'Seat / No.',
  'Status',
  'Score',
  'Total Marks',
  'Percentage (%)',
  'Grade',
  'Teacher Adj.',
  'Violations',
  'Duration (s)',
  'Submitted At (UTC)',
  'Submission ID',
] as const;

/**
 * Builds sorted Executive Gradebook rows matching the Edge Function's schema.
 */
export function buildGradebookRows(
  submissions: StudentSubmission[],
  options?: { gradeThresholds?: Partial<GradeThresholds> | null }
): Array<Array<string | number>> {
  const sorted = [...submissions].sort((a, b) => {
    const pctDiff = (b.percentage || 0) - (a.percentage || 0);
    if (pctDiff !== 0) return pctDiff;
    return (a.studentName || '').localeCompare(b.studentName || '');
  });

  const rows: Array<Array<string | number>> = [[...GRADEBOOK_HEADERS]];
  sorted.forEach((sub, idx) => {
    const pct = Number(sub.percentage) || 0;
    const grade = deriveGradeFromPercentage(pct, options?.gradeThresholds).grade;
    const submittedDisplay = sub.submittedAt
      ? (() => {
          const d = new Date(sub.submittedAt);
          return Number.isNaN(d.getTime())
            ? sub.submittedAt
            : d.toISOString().replace('T', ' ').slice(0, 19);
        })()
      : '';

    rows.push([
      idx + 1,
      sub.studentName || 'Candidate',
      sub.studentClass || '',
      sub.candidateNumber || '',
      sub.status || 'submitted',
      roundMark(sub.score),
      roundMark(sub.totalMarks),
      Number(pct.toFixed(1)),
      grade,
      roundMark(sub.teacherAdjustedMarks),
      Number(sub.violationsCount) || 0,
      Number(sub.durationSeconds) || 0,
      submittedDisplay,
      sub.id || '',
    ]);
  });

  return rows;
}
