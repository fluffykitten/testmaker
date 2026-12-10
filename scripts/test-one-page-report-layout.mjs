import assert from 'node:assert/strict';

// Minimal browser globals for importing client modules in Node
const memStorage = new Map();
if (!globalThis.localStorage) {
  globalThis.localStorage = {
    getItem: (k) => (memStorage.has(k) ? memStorage.get(k) : null),
    setItem: (k, v) => memStorage.set(k, String(v)),
    removeItem: (k) => memStorage.delete(k),
    clear: () => memStorage.clear(),
  };
}
if (!globalThis.window) {
  globalThis.window = {
    localStorage: globalThis.localStorage,
    dispatchEvent: () => true,
    addEventListener: () => {},
    removeEventListener: () => {},
    location: { origin: 'http://localhost', href: 'http://localhost/' },
  };
}
if (!globalThis.CustomEvent) {
  globalThis.CustomEvent = class CustomEvent {
    constructor(type, init) {
      this.type = type;
      this.detail = init?.detail;
    }
  };
}

const {
  DEFAULT_ONE_PAGE_REPORT_LAYOUT,
  normalizeOnePageReportLayout,
  resolveEffectiveOnePageLayout,
} = await import('../src/lib/onePageReportLayout.ts');

const {
  getOnePageReportLayoutSettings,
  saveOnePageReportLayoutSettings,
} = await import('../src/lib/settings.ts');

const {
  getReportCardStyles,
  renderSingleStudentFeedbackReportHtml,
  buildReportCardDocumentHtml,
} = await import('../src/services/quizReportPdfService.ts');

const { roundMark, formatMark } = await import('../src/utils/markFormatUtils.ts');

let passed = 0;
let failed = 0;

function check(label, condition, detail = '') {
  if (condition) {
    console.log(`PASS: ${label}`);
    passed++;
  } else {
    console.error(`FAIL: ${label}${detail ? ` — ${detail}` : ''}`);
    failed++;
  }
}

// ── 1. Layout Normalization & Threshold Clamping ─────────────────────────────

const def = normalizeOnePageReportLayout(undefined);
check(
  'RPT-1: Defaults resolve to portrait, compact_4col, threshold 25',
  def.orientation === 'portrait' &&
    def.denseColumns === 'compact_4col' &&
    def.denseQuestionThreshold === 25,
  JSON.stringify(def)
);

const clamped = normalizeOnePageReportLayout({
  orientation: 'invalid',
  denseColumns: 'unknown',
  denseQuestionThreshold: 5,
});
check(
  'RPT-2: Invalid values fall back safely and clamp threshold floor to 10',
  clamped.orientation === 'portrait' &&
    clamped.denseColumns === 'compact_4col' &&
    clamped.denseQuestionThreshold === 10,
  JSON.stringify(clamped)
);

const clampedHigh = normalizeOnePageReportLayout({
  orientation: 'auto',
  denseColumns: 'full_5col',
  denseQuestionThreshold: 120,
});
check(
  'RPT-3: Threshold ceiling clamps to 60 and preserves valid auto/full_5col',
  clampedHigh.orientation === 'auto' &&
    clampedHigh.denseColumns === 'full_5col' &&
    clampedHigh.denseQuestionThreshold === 60,
  JSON.stringify(clampedHigh)
);

// ── 2. Effective Layout Resolution ───────────────────────────────────────────

const normalPortrait = resolveEffectiveOnePageLayout(20, DEFAULT_ONE_PAGE_REPORT_LAYOUT);
check(
  'RPT-4: 20 questions under default threshold (25) stays standard portrait',
  normalPortrait.isDense === false && normalPortrait.effectiveOrientation === 'portrait',
  JSON.stringify(normalPortrait)
);

const dense41Portrait = resolveEffectiveOnePageLayout(41, {
  orientation: 'portrait',
  denseColumns: 'compact_4col',
  denseQuestionThreshold: 25,
});
check(
  'RPT-5: 41 questions with portrait setting enables dense split in portrait',
  dense41Portrait.isDense === true &&
    dense41Portrait.effectiveOrientation === 'portrait' &&
    dense41Portrait.denseColumns === 'compact_4col',
  JSON.stringify(dense41Portrait)
);

const autoSmall = resolveEffectiveOnePageLayout(20, { orientation: 'auto', denseQuestionThreshold: 25 });
const autoLarge = resolveEffectiveOnePageLayout(41, { orientation: 'auto', denseQuestionThreshold: 25 });
check(
  'RPT-6: Auto orientation selects portrait for <=25 Qs and landscape for >25 Qs',
  autoSmall.effectiveOrientation === 'portrait' &&
    autoSmall.isDense === false &&
    autoLarge.effectiveOrientation === 'landscape' &&
    autoLarge.isDense === true,
  JSON.stringify({ autoSmall, autoLarge })
);

// ── 3. Stylesheet Checks (Zero Print Clipping + Dynamic @page + Columns) ─────

const stylesPortrait = getReportCardStyles('portrait');
const stylesLandscape = getReportCardStyles('landscape');
const printSection = stylesPortrait.split('@media print')[1] || '';

check(
  'RPT-7: Dynamic @page style tag present for portrait and landscape',
  stylesPortrait.includes('<style id="dynamicPageStyle">') &&
    stylesPortrait.includes('size: A4 portrait;') &&
    stylesLandscape.includes('size: A4 landscape;')
);

check(
  'RPT-8: Hard print clipping (height: 100vh / overflow: hidden) removed from @media print .student-page',
  !printSection.includes('max-height: 100vh') &&
    !printSection.includes('overflow: hidden') &&
    printSection.includes('overflow: visible;')
);

check(
  'RPT-9: Dense grid, column visibility (.cols-4 / .cols-5), rebalanced Marks widths, and .cell-clamp rules emitted',
  stylesPortrait.includes('.dense-tables-grid') &&
    stylesPortrait.includes('body.cols-4 .dense-tables-grid .col-topic') &&
    stylesPortrait.includes('body.cols-5 .dense-tables-grid .table-compact th.col-topic') &&
    stylesPortrait.includes('.dense-tables-grid .cell-clamp') &&
    stylesPortrait.includes('width: 21% !important;') &&
    stylesPortrait.includes('width: 20% !important;') &&
    stylesPortrait.includes('font-variant-numeric: tabular-nums;')
);

// ── 4. Single-Student HTML Rendering (15 Qs vs 41 Qs G12 English Mock) ──────

function buildMockSubmission(questionCount) {
  const topics = ['Reading Comprehension', 'Grammar & Usage', 'Vocabulary', 'Analytical Writing'];
  const questionResults = Array.from({ length: questionCount }, (_, idx) => {
    const isEssay = idx >= questionCount - 2;
    const isFinalEssay = isEssay && idx === questionCount - 1 && questionCount > 25;
    const isCorrect = idx % 3 !== 0;
    return {
      questionId: `q-${idx + 1}`,
      questionNumber: idx + 1,
      topic: topics[idx % topics.length],
      options: isEssay ? undefined : ['Option A', 'Option B', 'Option C', 'Option D'],
      gradingMethod: isEssay ? 'ai' : 'mcq',
      studentAnswer: isEssay
        ? 'The author contrasts industrial progress with pastoral memory across paragraphs three and four to emphasize quiet alienation in urban life.'
        : ['A', 'B', 'C', 'D'][idx % 4],
      correctAnswer: isEssay
        ? 'Identifies the tension between urbanization and pastoral nostalgia with textual evidence from paragraphs 3–4.'
        : 'B',
      earnedMarks: isFinalEssay ? 20 : isCorrect ? 1 : 0,
      maxMarks: isFinalEssay ? 30 : 1,
      isCorrect: isFinalEssay ? false : isCorrect,
    };
  });

  const earned = questionResults.reduce((s, q) => s + q.earnedMarks, 0);
  return {
    id: 'sub-mock-1',
    quizId: 'quiz-mock-1',
    quizCode: 'ENG-3141',
    quizTitle: 'G12 English Semester Exam Regular',
    subject: 'English',
    studentName: 'Test Candidate',
    studentClass: '12-A',
    candidateNumber: '20261201',
    score: earned,
    totalMarks: questionCount,
    percentage: Math.round((earned / questionCount) * 100),
    durationSeconds: 3600,
    submittedAt: Date.now(),
    violationsCount: 0,
    questionResults,
  };
}

const mockPlan = {
  teacherSummary: 'Consistent reading accuracy with minor gaps in synthesis.',
  strengths: ['Strong comprehension on literal and inferential items.'],
  weaknesses: ['Tighten textual citations in extended analytical items.'],
  improvementSteps: ['Practice timed paragraph annotations twice weekly.'],
};

const html15 = renderSingleStudentFeedbackReportHtml(buildMockSubmission(15), mockPlan, {
  layoutSettings: DEFAULT_ONE_PAGE_REPORT_LAYOUT,
});
check(
  'RPT-10: 15-question submission stays in standard single-table layout with parenthesized Marks',
  !html15.includes('class="dense-tables-grid"') &&
    html15.includes('data-dense="0"') &&
    html15.includes('Q15') &&
    html15.includes('(1/1)')
);

const html41 = renderSingleStudentFeedbackReportHtml(buildMockSubmission(41), mockPlan, {
  layoutSettings: { orientation: 'portrait', denseColumns: 'compact_4col', denseQuestionThreshold: 25 },
});
const tbodyMatches41 = html41.match(/<tbody>([\s\S]*?)<\/tbody>/g) || [];
const leftRowCount = tbodyMatches41[0] ? (tbodyMatches41[0].match(/<tr>/g) || []).length : 0;
const rightRowCount = tbodyMatches41[1] ? (tbodyMatches41[1].match(/<tr>/g) || []).length : 0;
const all41Present = Array.from({ length: 41 }, (_, i) => `Q${i + 1}`).every((qLabel) =>
  html41.includes(`>${qLabel}<`)
);

check(
  'RPT-11: 41-question submission switches to balanced 2-column dense split (21 + 20 rows) without Marks parens',
  html41.includes('class="dense-tables-grid"') &&
    html41.includes('data-dense="1"') &&
    html41.includes('data-question-count="41"') &&
    tbodyMatches41.length === 2 &&
    leftRowCount === 21 &&
    rightRowCount === 20 &&
    all41Present &&
    html41.includes('class="cell-clamp"') &&
    html41.includes('<span class="marks-score-dense">20/30</span>') &&
    !html41.includes('(20/30)'),
  `tbodies=${tbodyMatches41.length}, left=${leftRowCount}, right=${rightRowCount}, all41=${all41Present}`
);

// ── 5. Document Wrapper Toolbar Toggles & Auto-Fit Script ───────────────────

const docHtml = buildReportCardDocumentHtml({
  title: 'Test 41Q Report',
  headerLeftHtml: '<div>Header</div>',
  printButtonLabel: 'Print',
  pagesHtml: html41,
  showMarkScheme: true,
  initialOrientation: 'landscape',
  initialDenseColumns: 'full_5col',
  hasAnyDensePage: true,
  autoPrintDelayMs: 300,
});

check(
  'RPT-12: Document wrapper emits orientation/column selectors, initial classes, and fitPagesToOnePage script',
  docHtml.includes('class=" layout-landscape cols-5"') &&
    docHtml.includes('id="orientationSelect"') &&
    docHtml.includes('id="denseColsSelect"') &&
    docHtml.includes('id="fitScaleBadge"') &&
    docHtml.includes('function fitPagesToOnePage()') &&
    docHtml.includes("window.addEventListener('beforeprint', fitPagesToOnePage)"),
  'Missing expected document wrapper controls or classes'
);

// ── 6. Settings Persistence Round-Trip ───────────────────────────────────────

const savedLayout = saveOnePageReportLayoutSettings({
  orientation: 'auto',
  denseColumns: 'full_5col',
  denseQuestionThreshold: 32,
});
const reloadedLayout = getOnePageReportLayoutSettings();
check(
  'RPT-13: Local settings save & reload round-trip preserves values',
  savedLayout.orientation === 'auto' &&
    savedLayout.denseColumns === 'full_5col' &&
    savedLayout.denseQuestionThreshold === 32 &&
    reloadedLayout.orientation === 'auto' &&
    reloadedLayout.denseColumns === 'full_5col' &&
    reloadedLayout.denseQuestionThreshold === 32,
  JSON.stringify({ savedLayout, reloadedLayout })
);

// ── 7. Floating-Point Decimal Rounding & Formatting ──────────────────────────

const floatDrift = 54.34 + 0.67 + 0.67; // 55.68000000000001
check(
  'RPT-14: roundMark & formatMark strip IEEE 754 float noise and trailing zeros',
  floatDrift !== 55.68 &&
    roundMark(floatDrift) === 55.68 &&
    formatMark(floatDrift) === '55.68' &&
    formatMark(20.5) === '20.5' &&
    formatMark(56.0) === '56' &&
    formatMark(-0) === '0' &&
    roundMark(Number.NaN) === 0,
  `raw=${floatDrift}, rounded=${roundMark(floatDrift)}`
);

const floatSub = buildMockSubmission(41);
floatSub.score = 55.68000000000001;
floatSub.totalMarks = 70;
floatSub.percentage = 80;
floatSub.questionResults[40].earnedMarks = 19.340000000000003;
const htmlFloatCleaned = renderSingleStudentFeedbackReportHtml(floatSub, mockPlan, {
  layoutSettings: DEFAULT_ONE_PAGE_REPORT_LAYOUT,
});
check(
  'RPT-15: Report HTML renders clean decimals (55.68 / 70 and 19.34/30) with zero float tails',
  htmlFloatCleaned.includes('55.68 / 70') &&
    htmlFloatCleaned.includes('19.34/30') &&
    !htmlFloatCleaned.includes('55.68000000000001') &&
    !htmlFloatCleaned.includes('19.340000000000003')
);

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
assert.equal(failed, 0, `${failed} assertion(s) failed`);
