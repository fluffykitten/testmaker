export type OnePageReportOrientation = 'portrait' | 'landscape' | 'auto';
export type OnePageDenseColumns = 'compact_4col' | 'full_5col';

export interface OnePageReportLayoutSettings {
  orientation: OnePageReportOrientation;
  denseColumns: OnePageDenseColumns;
  denseQuestionThreshold: number;
}

export interface EffectiveOnePageLayout {
  isDense: boolean;
  effectiveOrientation: 'portrait' | 'landscape';
  denseColumns: OnePageDenseColumns;
  denseQuestionThreshold: number;
}

export const MIN_DENSE_QUESTION_THRESHOLD = 10;
export const MAX_DENSE_QUESTION_THRESHOLD = 60;

export const DEFAULT_ONE_PAGE_REPORT_LAYOUT: OnePageReportLayoutSettings = {
  orientation: 'portrait',
  denseColumns: 'compact_4col',
  denseQuestionThreshold: 25,
};

const VALID_ORIENTATIONS: ReadonlySet<OnePageReportOrientation> = new Set([
  'portrait',
  'landscape',
  'auto',
]);

const VALID_DENSE_COLUMNS: ReadonlySet<OnePageDenseColumns> = new Set([
  'compact_4col',
  'full_5col',
]);

/**
 * Normalizes untrusted or partial 1-page report layout settings into safe defaults.
 */
export function normalizeOnePageReportLayout(
  raw?: Partial<OnePageReportLayoutSettings> | null
): OnePageReportLayoutSettings {
  const orientation =
    raw?.orientation && VALID_ORIENTATIONS.has(raw.orientation)
      ? raw.orientation
      : DEFAULT_ONE_PAGE_REPORT_LAYOUT.orientation;

  const denseColumns =
    raw?.denseColumns && VALID_DENSE_COLUMNS.has(raw.denseColumns)
      ? raw.denseColumns
      : DEFAULT_ONE_PAGE_REPORT_LAYOUT.denseColumns;

  const parsedThreshold = Number(raw?.denseQuestionThreshold);
  const denseQuestionThreshold = Number.isFinite(parsedThreshold)
    ? Math.max(
        MIN_DENSE_QUESTION_THRESHOLD,
        Math.min(MAX_DENSE_QUESTION_THRESHOLD, Math.round(parsedThreshold))
      )
    : DEFAULT_ONE_PAGE_REPORT_LAYOUT.denseQuestionThreshold;

  return {
    orientation,
    denseColumns,
    denseQuestionThreshold,
  };
}

/**
 * Resolves the concrete layout mode (portrait vs landscape, single vs 2-column dense table)
 * for an exam with `questionCount` questions.
 */
export function resolveEffectiveOnePageLayout(
  questionCount: number,
  settings?: Partial<OnePageReportLayoutSettings> | null
): EffectiveOnePageLayout {
  const normalized = normalizeOnePageReportLayout(settings);
  const safeCount = Number.isFinite(questionCount) ? Math.max(0, questionCount) : 0;
  const isDense = safeCount > normalized.denseQuestionThreshold;
  const effectiveOrientation: 'portrait' | 'landscape' =
    normalized.orientation === 'auto'
      ? isDense
        ? 'landscape'
        : 'portrait'
      : normalized.orientation;

  return {
    isDense,
    effectiveOrientation,
    denseColumns: normalized.denseColumns,
    denseQuestionThreshold: normalized.denseQuestionThreshold,
  };
}
