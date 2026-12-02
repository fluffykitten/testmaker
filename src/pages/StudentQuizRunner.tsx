import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useBackdropDismiss } from '../hooks/useBackdropDismiss';
import { hasActiveTeacherSession, isSupabaseConfigured } from '../lib/supabase';
import type { Question } from '../types/database';
import type { ExamHeaderConfig } from '../services/testBuilderService';
import { resolveStudentQuiz, verifyTeacherUnlockPinDetailed, clearQuizMemoryCache, type StudentQuizData } from '../services/quizCodeService';
import {
  formatScheduleCountdown,
  formatScheduleWindowLabel,
  getLocalTimezoneLabel,
  parseScheduleTimestamp,
  type EffectiveQuizStatus,
} from '../lib/examSessionSchedule';
import {
  saveQuizSubmission,
  saveQuizSubmissionWithVerification,
  saveToSubmissionOutbox,
  exportSubmissionToFile,
  exportSubmissionToken,
  saveDeviceReceipt,
  ENABLE_POST_SUBMIT_RESULT_PIN,
  createPostSubmitResultPin,
  formatProctorTimestamp,
  cleanMcqOptionContent,
  type StudentSubmission,
  type QuestionSubmissionResult,
  type AnswerChangeLogEntry,
  type QuestionTimeAnalytics,
  type ExamForensics,
} from '../services/quizSubmissionService';
import {
  gradeDeterministicAnswer,
  resolveQuestionModelAnswer,
  extractMultiSelectTargetLetters,
  isDominantlyArabicText,
  ARABIC_OPTION_LETTERS,
} from '../services/deterministicGradingService';
import { evaluateAnswerWithGemini } from '../services/aiGradingService';
import {
  buildAnswersByQuestionId,
  computeCloudDraftFingerprint,
  didSubmitAttempt,
  resolveResumeClock,
  shouldResetSessionForCandidate,
} from '../lib/examSubmissionGuards';
import {
  splitPassageAndPrompt as splitPassageAndPromptPure,
  resolveInheritedStimulusPassage,
  parseInstructionLines,
  type QuestionParts,
} from '../lib/readingPassageUtils';
import {
  guardEntriesToSeed,
  isEdgeTouchStart,
  isRapidPop,
  shouldBlockTouchMove,
  shouldBlockWheel,
  wasRecentlyIntercepted,
} from '../lib/examGestureGuard';
import {
  hasAnyOptionDiagrams,
  resolveOptionDiagramUrl,
  resolveQuestionImageUrlsExcludingStandaloneSvg,
  stripInlineMarkdownImage,
} from '../utils/questionDiagramUtils';
import {
  exportIndividualStudentReportPdf,
  exportStudentFeedbackReportPdf,
} from '../services/quizReportPdfService';
import { ExamMathText } from '../components/ExamMathText';
import { stripDuplicateOptionsFromStem } from '../lib/gemini';
import { InlineGapText, hasInlineGaps } from '../components/InlineGapText';
import { ExamDataTable } from '../components/ExamDataTable';
import { hasMarkdownTable, stripMarkdownTables } from '../lib/markdownTable';
import {
  findTableCompletionSubIndex,
  hasBlankDataTableCells,
  parseTableCellAnswers,
} from '../lib/dataTableUtils';
import { PeriodicTableDrawer } from '../components/PeriodicTableDrawer';
import { ScientificCalculatorModal } from '../components/ScientificCalculatorModal';
import { ResourceBookletDrawer } from '../components/ResourceBookletDrawer';
import {
  applySymbolInsertion,
  classifyExamFallbackDomain,
  classifyQuestionDomain,
  getQuickSymbolsForDomain,
  type QuickSymbolItem,
} from '../utils/questionDomainDetector';
import {
  buildBookletResources,
  getQuestionBookletTrigger,
  getSubQuestionBookletTrigger,
  normalizeResourceKey,
} from '../utils/resourceBookletUtils';
import { ExamAttachmentModal } from '../components/ExamAttachmentModal';
import { ExamScratchpadModal } from '../components/ExamScratchpadModal';
import type { ExamAttachment } from '../services/quizManagerService';
import type { GradeThresholds } from '../utils/gradeThresholdUtils';
import { ExamAudioPlayer } from '../components/ExamAudioPlayer';
import { CandidateWatermark } from '../components/CandidateWatermark';
import {
  flushClipboard,
  detectMultiMonitor,
  getCanonicalProctorStudentId,
  requestSecureFullscreen,
  enableKeyboardLock,
  releaseKeyboardLock,
  applyMaskedPinInput,
  EXAM_LOCKED_KEYS,
  isCopyShortcut,
  isPasteShortcut,
  isWindowsOrCopilotKey,
} from '../utils/examSecurityUtils';
import {
  joinProctorSession,
  sendStudentHeartbeat,
  sendStudentViolation,
  leaveProctorSession,
  type ProctorStudentState,
  type ProctorCommand,
  type StudentExamStatus,
} from '../services/examProctorRealtimeService';
import {
  isAllowedProctorCommand,
  claimCommandId,
  clampAddTimeMinutes,
  sanitizeAnnouncement,
  recentViolationsSlice,
} from '../lib/proctorGuards';
import { recordProctorAuditEvent } from '../services/proctorAuditLogService';
import {
  getSchoolClasses,
  loadAndSyncSchoolClasses,
  getSavedSettings,
  loadAndSyncEmergencyExamButtonVisibility,
} from '../lib/settings';
import {
  filterRosterByTargetClasses,
  parseTargetClassList,
  resolveAvailableExamClasses,
} from '../lib/examTargetClasses';
import {
  type SecurityViolationTier,
  type SecurityTierAction,
  type SecurityTierEvent,
  DEFAULT_SECURITY_TIERS,
  normalizeSecurityTiers,
  resolveTierForStrike,
  resolveLockScreenPresentation,
  shouldCountAsStrike,
  applyTimePenalty,
  resolveUnlockClock,
  PENALTY_GRACE_SECONDS,
} from '../lib/securityTiers';
import {
  saveExamDraft,
  findLocalExamDraft,
  enterStudentExamSession,
  clearExamDraft,
  checkStudentAttemptSubmitted,
  getActiveStudentHeartbeatProof,
  buildStudentDraftIdentifier,
  type ExamDraftPayload,
} from '../services/examDraftService';
import {
  fetchPublicRosterDirectory,
  verifyStudentPin,
  withTeacherDummyRosterEntries,
  isTeacherDummyStudentName,
  type PublicRosterStudent,
} from '../services/studentRosterService';
import { CandidateNameAutocomplete } from '../components/CandidateNameAutocomplete';
import {
  ICM_LOGO_PATH,
  CAMBRIDGE_LOGO_PATH,
  DEFAULT_SCHOOL_LOGO,
  DEFAULT_CAMBRIDGE_LOGO,
} from '../assets/logoConstants';
import './StudentQuizRunner.css';

const EXAM_FONT_SCALE_STEPS = [0.9, 1, 1.15, 1.3, 1.5] as const;
const EXAM_FONT_SCALE_STORAGE_KEY = 'icm_exam_font_scale';

interface StudentQuizRunnerProps {
  testIdOrCode?: string;
  initialQuestions?: Question[];
  initialHeaderConfig?: ExamHeaderConfig;
  onExit?: () => void;
  onSwitchToGameMode?: () => void;
}

interface ViolationRecord {
  type: 'tab_switch' | 'fullscreen_exit' | 'blocked_shortcut' | 'window_blur' | 'multi_monitor';
  timestamp: string;
  detail: string;
  elapsedExamSeconds?: number;
}

interface ModelAnswerClause {
  label: string;
  content: string;
  marks?: string;
}

function parseModelAnswerClauses(rawText: string): ModelAnswerClause[] {
  if (!rawText) return [];

  // Split by semicolon or newline
  const rawParts = rawText
    .split(/(?:;|\n)+/)
    .map((p) => p.trim())
    .filter(Boolean);

  const results: ModelAnswerClause[] = [];

  for (const part of rawParts) {
    let text = part;

    // 1. Extract subId or label prefix like "4(a)", "(a)", "4(e)(i)", "State at $T_1$:", "State at T1:", "anode:"
    let label = '';
    const labelMatch = text.match(/^(\d*\([a-z0-9ivx]+\)(?:\([a-z0-9ivx]+\))?|state at \$?[a-z0-9_]+\$?:|[a-z0-9\s\$_\{\}]+:)/i);
    if (labelMatch) {
      label = labelMatch[1].replace(/:$/, '').trim();
      text = text.slice(labelMatch[0].length).trim();
    }

    // 2. Extract mark annotations: [1], [2], [M1], [A1], (1 mark), [2 marks], (1), (2)
    let marks = '';
    const marksMatch = text.match(/(?:\[|\()(\d+)\s*(?:marks?|m)?(?:\]|\))/i) || text.match(/\[([A-Za-z0-9\s]+)\]/);
    if (marksMatch) {
      marks = marksMatch[1];
    }

    // 3. Clean marks from text
    const cleanText = text
      .replace(/\[\s*(?:\d+|[A-Za-z]\d*)\s*(?:marks?)?\s*\]/gi, '')
      .replace(/\(\s*\d+\s*(?:marks?)?\s*\)/gi, '')
      .trim();

    results.push({
      label,
      content: cleanText || text,
      marks: marks ? `${marks} mark${marks !== '1' && !isNaN(Number(marks)) ? 's' : ''}` : undefined,
    });
  }

  return results;
}

function renderStructuredModelAnswer(markScheme: any) {
  const rawText = typeof markScheme === 'string'
    ? markScheme
    : Array.isArray(markScheme?.marking_points)
      ? markScheme.marking_points.join('; ')
      : markScheme?.acceptable_answers?.join('; ') || 'Credit valid scientific derivation';

  const clauses = parseModelAnswerClauses(rawText);

  if (clauses.length <= 1) {
    return (
      <div className="sol-points-single" style={{ padding: '8px 12px', background: 'var(--color-surface-sunken)', borderRadius: 'var(--radius-md)', border: '1px solid var(--color-border)' }}>
        <ExamMathText content={rawText} />
      </div>
    );
  }

  return (
    <div className="sol-points-grid" style={{ display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '6px' }}>
      {clauses.map((clause, cIdx) => (
        <div
          key={cIdx}
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '10px',
            background: 'var(--color-surface-sunken)',
            padding: '8px 12px',
            borderRadius: 'var(--radius-md)',
            border: '1px solid var(--color-border)',
            fontSize: '0.875rem',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flex: 1, minWidth: 0 }}>
            {clause.label ? (
              <span
                style={{
                  fontWeight: 800,
                  fontSize: '0.75rem',
                  padding: '2px 8px',
                  borderRadius: '6px',
                  background: 'var(--color-primary-500, #8b5cf6)',
                  color: '#ffffff',
                  whiteSpace: 'nowrap',
                }}
              >
                <ExamMathText content={clause.label} />
              </span>
            ) : (
              <span style={{ color: 'var(--color-text-secondary)', fontWeight: 700 }}>•</span>
            )}
            <div style={{ flex: 1, color: 'var(--color-text-primary)' }}>
              <ExamMathText content={clause.content} />
            </div>
          </div>
          {clause.marks && (
            <span
              style={{
                fontSize: '0.75rem',
                fontWeight: 700,
                background: 'rgba(255, 255, 255, 0.08)',
                padding: '2px 8px',
                borderRadius: '6px',
                color: 'var(--color-text-secondary)',
                whiteSpace: 'nowrap',
              }}
            >
              [{clause.marks}]
            </span>
          )}
        </div>
      ))}
    </div>
  );
}

// ─── Module-Level Pure Text Parsing Helpers (Zero TDZ) ─────────────────────
function cleanQuestionStem(stem: string, options?: string[] | null): string {
  return stripDuplicateOptionsFromStem(stem, options);
}

function cleanOptionText(text: string, oIdx: number): string {
  return cleanMcqOptionContent(text, oIdx);
}

interface McqChoiceDisplayState {
  canonicalLetter: string;
  displayLetter: string;
  isSelected: boolean;
  isArabicQ: boolean;
}

function getMcqChoiceDisplayState(
  question: { question_text?: string | null; options?: string[] | null },
  answerValue: unknown,
  optionIndex: number,
  isMultiSelect: boolean
): McqChoiceDisplayState {
  const canonicalLetter = String.fromCharCode(65 + optionIndex);
  const opts = question.options || [];
  const hasArabicPrefixedOptions = opts.some((o) => /^[\s(]*[أإآابجدهـ][\s).:-]/u.test(o.trim()));
  const hasAnyOptions = opts.length > 0;
  const isArabicQ = hasAnyOptions
    ? hasArabicPrefixedOptions || isDominantlyArabicText(opts.join(' '))
    : isDominantlyArabicText(question.question_text || '');
  const displayLetter =
    isArabicQ && optionIndex < ARABIC_OPTION_LETTERS.length
      ? ARABIC_OPTION_LETTERS[optionIndex]
      : canonicalLetter;

  let isSelected = false;
  if (isMultiSelect) {
    const selectedTokens: string[] =
      String(answerValue || '')
        .toUpperCase()
        .match(/[A-Z\u0621-\u064A]/g) ?? [];
    isSelected =
      selectedTokens.includes(canonicalLetter) ||
      selectedTokens.includes(displayLetter.toUpperCase());
  } else {
    isSelected =
      answerValue !== undefined &&
      answerValue !== null &&
      answerValue !== '' &&
      !Number.isNaN(Number(answerValue)) &&
      Number(answerValue) === optionIndex;
  }

  return { canonicalLetter, displayLetter, isSelected, isArabicQ };
}

function getWordCount(text: string): { words: number; chars: number } {
  if (!text || !text.trim()) return { words: 0, chars: 0 };
  const trimmed = text.trim();
  const words = trimmed.split(/\s+/).filter(Boolean).length;
  return { words, chars: trimmed.length };
}

function hasValidStudentResponse(val: string | number | undefined): boolean {
  if (val === undefined || val === null) return false;
  if (typeof val === 'number') return !isNaN(val);
  const str = String(val).trim();
  if (!str) return false;
  if (str.startsWith('{') && str.endsWith('}')) {
    try {
      const parsed = JSON.parse(str);
      if (parsed && typeof parsed === 'object') {
        return Object.values(parsed).some((v) => String(v ?? '').trim().length > 0);
      }
    } catch {
      // fall through
    }
  }
  return true;
}

function splitPassageAndPrompt(
  text: string,
  options?: string[] | null,
  opts?: { allowParagraphHeuristic?: boolean }
): QuestionParts {
  if (!text) return { passageText: null, promptText: '' };
  const clean = cleanQuestionStem(text, options);
  return splitPassageAndPromptPure(text, options, {
    ...opts,
    cleanText: clean,
  });
}

export function StudentQuizRunner({
  testIdOrCode,
  initialQuestions,
  initialHeaderConfig,
  onExit,
  onSwitchToGameMode,
}: StudentQuizRunnerProps) {
  // Test Data State
  const [loading, setLoading] = useState(!initialQuestions);
  const [loadingStage, setLoadingStage] = useState<'queuing' | 'fetching'>('fetching');
  const [isSlowLoading, setIsSlowLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isQuizPaused, setIsQuizPaused] = useState<boolean>(false);
  const [scheduleBlockStatus, setScheduleBlockStatus] = useState<EffectiveQuizStatus | null>(null);
  const [scheduledWindow, setScheduledWindow] = useState<{ startAt?: string | null; endAt?: string | null }>({});
  const [serverClockOffsetMs, setServerClockOffsetMs] = useState<number>(0);
  const [waitingTickNowMs, setWaitingTickNowMs] = useState<number>(() => Date.now());
  const [title, setTitle] = useState(initialHeaderConfig?.title || 'Interactive Examination');
  const [headerConfig, setHeaderConfig] = useState<ExamHeaderConfig | undefined>(initialHeaderConfig);
  const [gradeThresholds, setGradeThresholds] = useState<GradeThresholds | undefined>((initialHeaderConfig as any)?.gradeThresholds);
  const [questions, setQuestions] = useState<Question[]>(initialQuestions || []);

  // Session Persistence Key (per exam code) - Migrated to localStorage to survive tab & browser crashes
  const sessionKey = `exam_sess_${testIdOrCode || 'testrun'}`;
  const getSavedExamState = () => {
    try {
      const raw = localStorage.getItem(sessionKey) || sessionStorage.getItem(sessionKey);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  };
  const savedExam = useRef(getSavedExamState()).current;

  // Candidate Info & Verification State
  const [candidateName, setCandidateName] = useState<string>(() => savedExam?.candidateName || '');
  const [candidateClass, setCandidateClass] = useState<string>(() => savedExam?.candidateClass || '');
  const [candidateNumber, setCandidateNumber] = useState<string>(() => savedExam?.candidateNumber || '');
  const [startTime, setStartTime] = useState<number>(() => savedExam?.startTime || Date.now());
  const [studentPinInput, setStudentPinInput] = useState<string>(() => savedExam?.studentPin || '');
  const [studentPinError, setStudentPinError] = useState<string | null>(null);
  const [attemptBlockedMessage, setAttemptBlockedMessage] = useState<string | null>(null);
  const [requireStudentPin, setRequireStudentPin] = useState<boolean>(() => savedExam?.requireStudentPin ?? false);
  const [limitOneAttempt, setLimitOneAttempt] = useState<boolean>(() => savedExam?.limitOneAttempt ?? true);
  const [detectedDraft, setDetectedDraft] = useState<ExamDraftPayload | null>(null);
  const [isCheckingAttempt, setIsCheckingAttempt] = useState<boolean>(false);

  // Configured Classes and Student Roster
  const [configuredClasses, setConfiguredClasses] = useState<string[]>(() => getSchoolClasses());
  const [examTargetClass, setExamTargetClass] = useState<string>(() => savedExam?.targetClass || '');
  const [schoolRoster, setSchoolRoster] = useState<PublicRosterStudent[]>([]);
  const [isCustomClass, setIsCustomClass] = useState<boolean>(() => {
    if (!savedExam?.candidateClass) return false;
    const initialList = resolveAvailableExamClasses(getSchoolClasses(), savedExam?.targetClass);
    return !initialList.includes(savedExam.candidateClass);
  });
  const [lobbyError, setLobbyError] = useState<string | null>(null);

  const selectableExamClasses = useMemo(
    () => resolveAvailableExamClasses(configuredClasses, examTargetClass),
    [configuredClasses, examTargetClass]
  );

  const selectableRoster = useMemo(
    () =>
      withTeacherDummyRosterEntries(
        filterRosterByTargetClasses(schoolRoster, examTargetClass),
        selectableExamClasses
      ),
    [schoolRoster, examTargetClass, selectableExamClasses]
  );

  useEffect(() => {
    const handleClassesUpdated = (e: Event) => {
      const custom = e as CustomEvent<{ classes?: string[] }>;
      const nextClasses = custom.detail?.classes || getSchoolClasses();
      if (nextClasses && nextClasses.length > 0) {
        setConfiguredClasses(nextClasses);
      }
    };
    window.addEventListener('school_classes_updated', handleClassesUpdated);

    if (hasActiveTeacherSession()) {
      loadAndSyncSchoolClasses().then((classes) => {
        if (classes && classes.length > 0) {
          setConfiguredClasses(classes);
        }
      });
    }
    if (initialQuestions && initialQuestions.length > 0) {
      fetchPublicRosterDirectory().then((roster) => {
        if (roster && roster.length > 0) {
          setSchoolRoster(roster);
        }
      });
    }

    return () => {
      window.removeEventListener('school_classes_updated', handleClassesUpdated);
    };
  }, [initialQuestions]);

  useEffect(() => {
    const explicitTargets = parseTargetClassList(examTargetClass);
    if (
      explicitTargets.length === 1 &&
      selectableExamClasses.length === 1 &&
      !candidateClass &&
      !isCustomClass &&
      !savedExam?.hasStarted
    ) {
      setCandidateClass(selectableExamClasses[0]);
    }
  }, [examTargetClass, selectableExamClasses, candidateClass, isCustomClass, savedExam?.hasStarted]);

  // Exam Progress State
  const [currentIndex, setCurrentIndex] = useState<number>(() => savedExam?.currentIndex || 0);
  const [answers, setAnswers] = useState<Record<string | number, string | number>>(() => savedExam?.answers || {});
  const [manualMathHelperTargets, setManualMathHelperTargets] = useState<Record<string, boolean>>({});
  const structuredTextareaRefs = useRef<Record<string, HTMLTextAreaElement | null>>({});
  const [flaggedIndices, setFlaggedIndices] = useState<Set<number>>(() => new Set(savedExam?.flaggedIndices || []));
  const [audioProgress, setAudioProgress] = useState<Record<string, { currentTime: number; playedCount: number }>>(
    () => savedExam?.audioProgress || {}
  );
  const [isExamMode, setIsExamMode] = useState<boolean>(() => savedExam?.isExamMode ?? true); // true = Strict Timed Exam, false = Practice Mode
  const [showInstantSolutions, setShowInstantSolutions] = useState<boolean>(() => savedExam?.showInstantSolutions ?? false);
  const [allowStudentScriptDownload, setAllowStudentScriptDownload] = useState<boolean>(() => savedExam?.allowStudentScriptDownload ?? false);
  const [isTeacherLocked, setIsTeacherLocked] = useState<boolean>(() => !!testIdOrCode);
  const [hasStarted, setHasStarted] = useState<boolean>(() => savedExam?.hasStarted || false);
  const [isSubmitted, setIsSubmitted] = useState<boolean>(() => savedExam?.isSubmitted || false);
  const examDurationSec = ((headerConfig?.durationMinutes || 45) * 60);
  const [targetEndTime, setTargetEndTime] = useState<number | null>(() => {
    if (savedExam?.targetEndTime) return savedExam.targetEndTime;
    if (savedExam?.hasStarted && savedExam?.startTime) {
      return savedExam.startTime + ((savedExam?.timeLeft ?? examDurationSec) * 1000);
    }
    return null;
  });
  const [timeLeft, setTimeLeft] = useState<number>(() => {
    if (savedExam?.targetEndTime) {
      return Math.max(0, Math.round((savedExam.targetEndTime - Date.now()) / 1000));
    }
    return savedExam?.timeLeft ?? examDurationSec;
  });
  const effectiveDurationMinutes = headerConfig?.durationMinutes || (timeLeft ? Math.round(timeLeft / 60) : 45);

  // Reference & Tool Drawers & Permissions
  const [showPeriodicTable, setShowPeriodicTable] = useState<boolean>(false);
  const [showCalculator, setShowCalculator] = useState<boolean>(false);
  const [showResourceBooklet, setShowResourceBooklet] = useState<boolean>(false);
  const [activeBookletResourceRef, setActiveBookletResourceRef] = useState<string | null>(null);
  const openResourceBooklet = useCallback((refId?: string | null) => {
    setActiveBookletResourceRef(refId ?? null);
    setShowResourceBooklet(true);
  }, []);
  const [showAttachmentModal, setShowAttachmentModal] = useState<boolean>(false);
  const [showScratchpad, setShowScratchpad] = useState<boolean>(false);
  const [allowCalculator, setAllowCalculator] = useState<boolean | undefined>(() => savedExam?.allowCalculator);
  const [calculatorType, setCalculatorType] = useState<'scientific' | 'basic'>(() => savedExam?.calculatorType || 'scientific');
  const [allowPeriodicTable, setAllowPeriodicTable] = useState<boolean | undefined>(() => savedExam?.allowPeriodicTable);
  const [allowScratchpad, setAllowScratchpad] = useState<boolean | undefined>(() => savedExam?.allowScratchpad);
  const [_allowFormulaSheet, setAllowFormulaSheet] = useState<boolean | undefined>(() => savedExam?.allowFormulaSheet);
  const [examAttachments, setExamAttachments] = useState<ExamAttachment[]>(() => savedExam?.attachments || []);
  const [showMobileNav, setShowMobileNav] = useState<boolean>(false);
  const [timeWarning, setTimeWarning] = useState<string | null>(null);
  const [isStemScrolledPast, setIsStemScrolledPast] = useState<boolean>(false);
  const [examFontScale, setExamFontScale] = useState<number>(() => {
    try {
      const stored = window.localStorage.getItem(EXAM_FONT_SCALE_STORAGE_KEY);
      const parsed = stored ? Number(stored) : NaN;
      if ((EXAM_FONT_SCALE_STEPS as readonly number[]).includes(parsed)) {
        return parsed;
      }
    } catch {
      // Ignore storage access failures in restricted environments
    }
    return 1;
  });

  useEffect(() => {
    try {
      window.localStorage.setItem(EXAM_FONT_SCALE_STORAGE_KEY, String(examFontScale));
    } catch {
      // Ignore storage access failures in restricted environments
    }
  }, [examFontScale]);

  const decreaseExamFontScale = useCallback(() => {
    setExamFontScale((prev) => {
      const idx = (EXAM_FONT_SCALE_STEPS as readonly number[]).indexOf(prev);
      if (idx === -1) return 1;
      return EXAM_FONT_SCALE_STEPS[Math.max(0, idx - 1)];
    });
  }, []);

  const increaseExamFontScale = useCallback(() => {
    setExamFontScale((prev) => {
      const idx = (EXAM_FONT_SCALE_STEPS as readonly number[]).indexOf(prev);
      if (idx === -1) return 1;
      return EXAM_FONT_SCALE_STEPS[Math.min(EXAM_FONT_SCALE_STEPS.length - 1, idx + 1)];
    });
  }, []);

  const resetExamFontScale = useCallback(() => {
    setExamFontScale(1);
  }, []);

  // Grading, Verification & AI Evaluation State
  const [isGrading, setIsGrading] = useState<boolean>(false);
  const [gradingProgressText, setGradingProgressText] = useState<string>('');
  const [completedSubmission, setCompletedSubmission] = useState<StudentSubmission | null>(() => savedExam?.completedSubmission || null);
  const [syncStatus, setSyncStatus] = useState<'idle' | 'syncing' | 'synced' | 'offline_failed'>(() => savedExam?.syncStatus || 'idle');
  const [syncErrorMessage, setSyncErrorMessage] = useState<string | null>(() => savedExam?.syncErrorMessage || null);
  const [hasCopiedToken, setHasCopiedToken] = useState<boolean>(false);
  const [isRetryingSync, setIsRetryingSync] = useState<boolean>(false);
  const [resolvedQuizCode, setResolvedQuizCode] = useState<string>(() => (savedExam?.completedSubmission?.quizCode || testIdOrCode || 'EXAM').toUpperCase());
  const [resolvedTestId, setResolvedTestId] = useState<string>(() => testIdOrCode || 'direct_quiz');
  const [resolvedPublishedId, setResolvedPublishedId] = useState<string | null>(null);

  /**
   * One canonical draft/attempt id for the whole sitting. The initial and periodic
   * draft writes used different ids, which made the first 50 s of a published exam
   * unrecoverable.
   */
  const effectiveDraftQuizId = useMemo(
    () => resolvedPublishedId || resolvedTestId || testIdOrCode || 'direct_quiz',
    [resolvedPublishedId, resolvedTestId, testIdOrCode]
  );

  // 🔒 Security & Anti-Cheating State
  const [securityEnabled, setSecurityEnabled] = useState(() => savedExam?.securityEnabled ?? true);
  const [enableWatermark, setEnableWatermark] = useState<boolean>(() => savedExam?.enableWatermark ?? false);
  const [enableMultiMonitorDetection, setEnableMultiMonitorDetection] = useState<boolean>(() => savedExam?.enableMultiMonitorDetection ?? false);
  const [requireTeacherUnlock, setRequireTeacherUnlock] = useState<boolean>(() => savedExam?.requireTeacherUnlock ?? true);
  // The plaintext invigilator PIN is never sent to a candidate browser; only its
  // salted hash is available for offline verification.
  const [teacherPinHash, setTeacherPinHash] = useState<string>(
    () => savedExam?.teacherPinHash || initialHeaderConfig?.teacherPinHash || ''
  );
  const [isLockedByProctor, setIsLockedByProctor] = useState<boolean>(() => savedExam?.isLockedByProctor || false);
  const [lockReason, setLockReason] = useState<string>(() => savedExam?.lockReason || '');
  const [lockTime, setLockTime] = useState<string>(() => savedExam?.lockTime || '');
  const [pinInput, setPinInput] = useState<string>('');
  const [pinError, setPinError] = useState<string | null>(null);
  const [isUnlocking, setIsUnlocking] = useState<boolean>(false);
  const [violations, setViolations] = useState<ViolationRecord[]>(() => savedExam?.violations || []);
  const [maxViolations, setMaxViolations] = useState<number>(() => savedExam?.maxViolations ?? 0);

  // 🚨 Violation Escalation Tiers & Strike Tracking (School-Wide Policy)
  const [securityTiers, setSecurityTiers] = useState<SecurityViolationTier[]>(() => {
    if (savedExam?.securityTiersSnapshot && Array.isArray(savedExam.securityTiersSnapshot) && savedExam.securityTiersSnapshot.length > 0) {
      return normalizeSecurityTiers(savedExam.securityTiersSnapshot);
    }
    const settings = getSavedSettings();
    if (settings.securityTiers && settings.securityTiers.length > 0) {
      return normalizeSecurityTiers(settings.securityTiers);
    }
    return DEFAULT_SECURITY_TIERS;
  });
  const [strikeCount, setStrikeCount] = useState<number>(() => savedExam?.strikeCount ?? 0);
  const lastStrikeAtRef = useRef<number | null>(savedExam?.lastStrikeAt ?? null);
  const [totalPenaltySeconds, setTotalPenaltySeconds] = useState<number>(() => savedExam?.totalPenaltySeconds ?? 0);
  const [tierHistory, setTierHistory] = useState<SecurityTierEvent[]>(() => savedExam?.tierHistory ?? []);
  const [activeLockedTier, setActiveLockedTier] = useState<SecurityViolationTier | null>(null);
  const [isFinalSecurityLock, setIsFinalSecurityLock] = useState<boolean>(() => Boolean(savedExam?.autoSubmittedBySecurity));
  const [showFinalReceipt, setShowFinalReceipt] = useState<boolean>(false);
  const isLockedByProctorRef = useRef(isLockedByProctor);
  isLockedByProctorRef.current = isLockedByProctor;
  const prevLockedSyncRef = useRef(isLockedByProctor);
  const lockedSinceMsRef = useRef<number | undefined>(
    savedExam?.isLockedByProctor ? (Date.parse(savedExam?.lockTime || '') || Date.now()) : undefined
  );
  if (isLockedByProctor !== prevLockedSyncRef.current) {
    prevLockedSyncRef.current = isLockedByProctor;
    lockedSinceMsRef.current = isLockedByProctor ? Date.now() : undefined;
  }
  const isFinalSecurityLockRef = useRef(isFinalSecurityLock);
  isFinalSecurityLockRef.current = isFinalSecurityLock;

  const lockPresentation = useMemo(() => {
    return resolveLockScreenPresentation({
      tiers: securityTiers,
      strikeCount,
      activeTier: activeLockedTier,
      isFinalLock: isFinalSecurityLock,
      rawLockReason: lockReason,
    });
  }, [securityTiers, strikeCount, activeLockedTier, isFinalSecurityLock, lockReason]);
  const [securityAlert, setSecurityAlert] = useState<string | null>(null);
  const [showSubmitModal, setShowSubmitModal] = useState<boolean>(false);
  const [showEmergencyExitModal, setShowEmergencyExitModal] = useState<boolean>(false);
  const [hideEmergencyExamButton, setHideEmergencyExamButton] = useState<boolean>(
    () => (savedExam as any)?.hideEmergencyExamButton ?? getSavedSettings().hideEmergencyExamButton ?? false
  );
  const [emergencyExitReason, setEmergencyExitReason] = useState<string>(
    'Wi-Fi outage / Network unreachable'
  );
  const [multiMonitorDetected, setMultiMonitorDetected] = useState<boolean>(false);
  const [keyboardLockAvailable, setKeyboardLockAvailable] = useState<boolean | null>(null);
  const lastBlockedExitAtRef = useRef<number>(0);
  const [teacherAnnouncement, setTeacherAnnouncement] = useState<string | null>(null);
  const isSubmittingRef = useRef<boolean>(false);
  const isSubmittedRef = useRef<boolean>(isSubmitted);
  isSubmittedRef.current = isSubmitted;
  const submitExamRef = useRef<() => void>(() => { });
  const sendCurrentHeartbeatRef = useRef<(fullSync?: boolean) => void>(() => { });

  // Debounced session autosave: serialize at most once per quiet period, plus an
  // immediate flush when the tab is hidden (mobile browsers may kill it there).
  const sessionPayloadRef = useRef<Record<string, unknown> | null>(null);
  const sessionPersistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const persistSessionRef = useRef<() => void>(() => { });
  const latestCloudDraftRef = useRef<ExamDraftPayload | null>(null);
  const cloudDraftDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flushCloudDraftRef = useRef<(keepalive?: boolean) => void>(() => { });
  const lastSyncedCloudFingerprintRef = useRef<string>('');
  const lastSyncedCloudAtRef = useRef<number>(0);
  const lastStudentAuditWriteByTypeRef = useRef<Record<string, number>>({});
  const timerExpiryAutoSubmitTriggeredRef = useRef<boolean>(false);
  const timerExpiryAutoSubmitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 🕵️ Forensic Telemetry Refs (Answer Change History & Dwell Times)
  const answerChangeHistoryRef = useRef<AnswerChangeLogEntry[]>([]);
  const lastAnswerActionTimeRef = useRef<number>(Date.now());
  const textChangeDebounceRef = useRef<Record<string | number, any>>({});
  const currentQuestionEnterTimeRef = useRef<number>(Date.now());
  const activeQuestionIndexRef = useRef<number>(currentIndex);
  const questionTimeMapRef = useRef<
    Record<
      number,
      {
        totalDwellSeconds: number;
        visitCount: number;
        firstVisitElapsedSeconds: number;
        lastVisitElapsedSeconds: number;
      }
    >
  >({});
  const isWindowActiveRef = useRef<boolean>(true);

  // Timestamp of the last touch/wheel gesture that was intercepted instead of being
  // allowed to reach the browser's navigation engine. Used to suppress the
  // window_blur / tab_switch violations those gestures cause for a frame.
  const gestureGuardAtRef = useRef<number>(0);
  const markGestureIntercepted = useCallback(() => {
    gestureGuardAtRef.current = Date.now();
  }, []);

  // 🔐 Examiner / Teacher Emergency Recovery Action State
  const [showTeacherActionModal, setShowTeacherActionModal] = useState<boolean>(false);
  const [teacherActionType, setTeacherActionType] = useState<'resubmit' | 'unlock' | null>(null);
  const [teacherActionPin, setTeacherActionPin] = useState<string>('');
  const [teacherActionError, setTeacherActionError] = useState<string | null>(null);
  const [isTeacherActionRunning, setIsTeacherActionRunning] = useState<boolean>(false);
  const [teacherActionSuccess, setTeacherActionSuccess] = useState<string | null>(null);
  const [teacherActionProgressText, setTeacherActionProgressText] = useState<string>('');

  // Fullscreen tracking & enforcement for formal exam mode
  const [isFullscreenActive, setIsFullscreenActive] = useState<boolean>(() => {
    if (typeof document !== 'undefined') {
      return !!document.fullscreenElement;
    }
    return true;
  });

  // 1-Time 5-Second Grace Recovery for Accidental Esc / Fullscreen Exit
  const [fullscreenExitCount, setFullscreenExitCount] = useState<number>(
    () => (savedExam as any)?.fullscreenExitCount || 0
  );
  const [isFullscreenGraceActive, setIsFullscreenGraceActive] = useState<boolean>(false);
  const [fullscreenGraceSecondsLeft, setFullscreenGraceSecondsLeft] = useState<number>(5);
  const fullscreenExitCountRef = useRef<number>(fullscreenExitCount);
  fullscreenExitCountRef.current = fullscreenExitCount;

  const handleResumeFullscreen = useCallback(async () => {
    await requestSecureFullscreen();
    setIsFullscreenActive(true);
    setIsFullscreenGraceActive(false);
    setFullscreenGraceSecondsLeft(5);
  }, []);

  // Timer warning latches to prevent missed alerts during background tab throttling
  const hasShown5MinWarningRef = useRef<boolean>(false);
  const hasShown1MinWarningRef = useRef<boolean>(false);

  useEffect(() => {
    const handleFsStateSync = () => {
      setIsFullscreenActive(!!document.fullscreenElement);
    };
    handleFsStateSync();
    document.addEventListener('fullscreenchange', handleFsStateSync);
    return () => document.removeEventListener('fullscreenchange', handleFsStateSync);
  }, []);

  const sessionHash = useMemo(() => {
    return getCanonicalProctorStudentId({
      quizCode: resolvedQuizCode,
      studentName: candidateName,
      candidateNumber,
      studentClass: candidateClass,
    });
  }, [candidateName, candidateNumber, resolvedQuizCode, candidateClass]);

  // Diagram Zoom
  const [zoomedImage, setZoomedImage] = useState<string | null>(null);
  const [hasCopiedPin, setHasCopiedPin] = useState<boolean>(false);

  // 📌 Question references for scroll navigation
  const questionTargetRef = useRef<HTMLDivElement>(null);
  const questionCardRef = useRef<HTMLDivElement>(null);

  const containerRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLElement>(null);

  // Sync rendered header height (1-row desktop vs 2-row laptop toolbar) so sticky audio bar & sidebar never overlap
  useEffect(() => {
    const headerEl = headerRef.current;
    const rootEl = containerRef.current;
    if (!headerEl || !rootEl) return;

    const updateHeaderHeight = () => {
      const h = Math.ceil(headerEl.getBoundingClientRect().height);
      if (h > 0) {
        rootEl.style.setProperty('--sq-header-height', `${h}px`);
      }
    };

    updateHeaderHeight();

    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(updateHeaderHeight);
      observer.observe(headerEl);
      return () => observer.disconnect();
    }

    window.addEventListener('resize', updateHeaderHeight);
    return () => window.removeEventListener('resize', updateHeaderHeight);
  }, [hasStarted, isSubmitted, isGrading]);
  const submitModalDismiss = useBackdropDismiss(() => setShowSubmitModal(false));
  const emergencyModalDismiss = useBackdropDismiss(() => setShowEmergencyExitModal(false));
  const zoomModalDismiss = useBackdropDismiss(() => setZoomedImage(null));
  const mobileNavDismiss = useBackdropDismiss(() => setShowMobileNav(false));
  const teacherActionModalDismiss = useBackdropDismiss(() => {
    if (!isTeacherActionRunning) {
      setShowTeacherActionModal(false);
      setTeacherActionPin('');
      setTeacherActionError(null);
    }
  });

  // Track open reference modals/drawers in a ref so keydown handlers can dismiss them cleanly
  const activeModalsRef = useRef({
    zoomedImage,
    showCalculator,
    showPeriodicTable,
    showAttachmentModal,
    showScratchpad,
    showResourceBooklet,
    showSubmitModal,
    showEmergencyExitModal,
  });
  useEffect(() => {
    activeModalsRef.current = {
      zoomedImage,
      showCalculator,
      showPeriodicTable,
      showAttachmentModal,
      showScratchpad,
      showResourceBooklet,
      showSubmitModal,
      showEmergencyExitModal,
    };
  });

  // Accurate Sub-Questions and Answered Items Counting
  const quizStats = useMemo(() => {
    let totalItems = 0;
    let answeredItems = 0;

    for (let qIdx = 0; qIdx < questions.length; qIdx++) {
      const q = questions[qIdx];
      const isMcq = q.question_style === 'Multiple Choice' || q.question_style === 'Multiple Select' || (q.options && q.options.length > 0 && q.question_style !== 'Structured');
      if (q.sub_questions && q.sub_questions.length > 0 && !isMcq) {
        const tableOwnerSubIdx = findTableCompletionSubIndex(q);
        const rawTableAns = answers[`${qIdx}_table`];
        const hasTableVal = Object.values(parseTableCellAnswers(rawTableAns)).some(Boolean);
        for (let sIdx = 0; sIdx < q.sub_questions.length; sIdx++) {
          totalItems++;
          const subKey = `${qIdx}_${sIdx}`;
          let val = answers[subKey] !== undefined ? answers[subKey] : (answers[qIdx] as any)?.[sIdx];
          if (!hasValidStudentResponse(val) && sIdx === tableOwnerSubIdx && hasTableVal) {
            val = rawTableAns;
          }
          if (hasValidStudentResponse(val)) {
            answeredItems++;
          }
        }
      } else {
        totalItems++;
        const val = answers[qIdx];
        if (hasValidStudentResponse(val)) {
          answeredItems++;
        }
      }
    }

    return {
      totalItems,
      answeredItems,
      unansweredItems: Math.max(0, totalItems - answeredItems),
    };
  }, [questions, answers]);

  const isQuestionAnswered = useCallback(
    (qIdx: number): boolean => {
      const q = questions[qIdx];
      if (!q) return false;
      const isMcq =
        q.question_style === 'Multiple Choice' ||
        q.question_style === 'Multiple Select' ||
        Boolean(q.options && q.options.length > 0 && q.question_style !== 'Structured');
      if (q.sub_questions && q.sub_questions.length > 0 && !isMcq) {
        const tableOwnerSubIdx = findTableCompletionSubIndex(q);
        const rawTableAns = answers[`${qIdx}_table`];
        const hasTableVal = Object.values(parseTableCellAnswers(rawTableAns)).some(Boolean);
        return q.sub_questions.some((_, sIdx) => {
          const subKey = `${qIdx}_${sIdx}`;
          let val = answers[subKey] !== undefined ? answers[subKey] : (answers[qIdx] as any)?.[sIdx];
          if (!hasValidStudentResponse(val) && sIdx === tableOwnerSubIdx && hasTableVal) {
            val = rawTableAns;
          }
          return hasValidStudentResponse(val);
        });
      }
      return hasValidStudentResponse(answers[qIdx]);
    },
    [questions, answers]
  );

  // ─── 1. Load Quiz by Code or ID ─────────────────────────────────────────────
  useEffect(() => {
    if (initialQuestions && initialQuestions.length > 0) {
      setQuestions(initialQuestions);
      const eff = initialHeaderConfig?.durationMinutes || 45;
      if (!savedExam?.hasStarted) {
        setTimeLeft(eff * 60);
      }
      setLoading(false);
      return;
    }

    if (!testIdOrCode) {
      setError('No Quiz Code or Test ID provided.');
      setLoading(false);
      return;
    }

    const hydrateQuizMeta = (data: StudentQuizData, resetTime: boolean) => {
      const refreshedClasses = getSchoolClasses();
      if (refreshedClasses.length > 0) {
        setConfiguredClasses(refreshedClasses);
      }
      if (data.quizCode) setResolvedQuizCode(data.quizCode.toUpperCase());
      if (data.testId) setResolvedTestId(data.testId);
      if (data.publishedId) setResolvedPublishedId(data.publishedId);
      if ((data as any).gradeThresholds) setGradeThresholds((data as any).gradeThresholds);
      setExamTargetClass(data.targetClass || '');
      setTitle(data.title);
      const resolvedDuration = data.durationMinutes || data.headerConfig?.durationMinutes || 45;
      setHeaderConfig(
        data.headerConfig
          ? { ...data.headerConfig, durationMinutes: resolvedDuration }
          : {
            title: data.title || 'Examination',
            schoolName: '',
            subject: 'Assessment',
            subjectCode: '',
            durationMinutes: resolvedDuration,
            instructions: '',
          }
      );
      if (resetTime && !savedExam?.hasStarted) {
        setTimeLeft(resolvedDuration * 60);
      }
    };

    let isCancelled = false;

    async function load() {
      setLoading(true);
      try {
        if (isSupabaseConfigured() && !hasActiveTeacherSession()) {
          setLoadingStage('queuing');
          const bootJitterMs = Math.floor(Math.random() * 6000);
          if (bootJitterMs > 50) {
            await new Promise((r) => setTimeout(r, bootJitterMs));
          }
        }
        if (isCancelled) return;
        setLoadingStage('fetching');
        const data = await resolveStudentQuiz(testIdOrCode!);
        if (isCancelled) return;
        if (!data) {
          setError(`Quiz "${testIdOrCode}" not found. Please check your quiz code with your teacher.`);
          return;
        }

        if (data.serverNow) {
          const serverMs = Date.parse(data.serverNow);
          if (Number.isFinite(serverMs)) {
            setServerClockOffsetMs(serverMs - Date.now());
          }
        }
        setScheduledWindow({
          startAt: data.scheduledStartAt ?? null,
          endAt: data.scheduledEndAt ?? null,
        });

        const resolvedStatus: EffectiveQuizStatus =
          data.scheduleStatus || (data.isActive === false ? 'paused' : 'active');

        if (resolvedStatus !== 'active') {
          setIsQuizPaused(true);
          setScheduleBlockStatus(resolvedStatus);
          hydrateQuizMeta(data, false);
        } else if (data.questions.length === 0) {
          setError(`No questions found for quiz "${testIdOrCode}". Please check your quiz code with your teacher.`);
        } else {
          setIsQuizPaused(false);
          setScheduleBlockStatus(null);
          hydrateQuizMeta(data, true);
          const rosterJitterMs = 150 + Math.floor(Math.random() * 1000);
          setTimeout(() => {
            fetchPublicRosterDirectory().then((roster) => {
              if (roster && roster.length > 0) {
                setSchoolRoster(roster);
              }
            });
          }, rosterJitterMs);
          setQuestions(data.questions);
          if (data.isExamMode !== undefined) {
            setIsExamMode(data.isExamMode);
          }
          if (data.showInstantSolutions !== undefined) {
            setShowInstantSolutions(Boolean(data.showInstantSolutions));
          }
          if (data.allowStudentScriptDownload !== undefined) {
            setAllowStudentScriptDownload(Boolean(data.allowStudentScriptDownload));
          }
          if (data.securityEnabled !== undefined) {
            setSecurityEnabled(data.securityEnabled);
          }
          if (data.maxViolations !== undefined) {
            setMaxViolations(data.maxViolations);
          }
          if (data.securityTiers && !savedExam?.securityTiersSnapshot) {
            setSecurityTiers(normalizeSecurityTiers(data.securityTiers));
          }
          if (data.enableWatermark !== undefined) {
            setEnableWatermark(data.enableWatermark);
          }
          if (data.enableMultiMonitorDetection !== undefined) {
            setEnableMultiMonitorDetection(data.enableMultiMonitorDetection);
          }
          if (data.hideEmergencyExamButton !== undefined) {
            setHideEmergencyExamButton(data.hideEmergencyExamButton);
          } else {
            setHideEmergencyExamButton(getSavedSettings().hideEmergencyExamButton ?? false);
          }
          if (data.requireTeacherUnlock !== undefined) {
            setRequireTeacherUnlock(data.requireTeacherUnlock);
          }
          if (data.teacherPinHash) {
            setTeacherPinHash(data.teacherPinHash);
          } else if (data.headerConfig?.teacherPinHash) {
            setTeacherPinHash(data.headerConfig.teacherPinHash);
          }
          if (data.requireStudentPin !== undefined) {
            setRequireStudentPin(data.requireStudentPin);
          }
          if (data.limitOneAttempt !== undefined) {
            setLimitOneAttempt(data.limitOneAttempt);
          }
          if (data.allowCalculator !== undefined) {
            setAllowCalculator(data.allowCalculator);
          }
          if (data.calculatorType) {
            setCalculatorType(data.calculatorType);
          }
          if (data.allowPeriodicTable !== undefined) {
            setAllowPeriodicTable(data.allowPeriodicTable);
          }
          if (data.allowScratchpad !== undefined) {
            setAllowScratchpad(data.allowScratchpad);
          }
          if (data.allowFormulaSheet !== undefined) {
            setAllowFormulaSheet(data.allowFormulaSheet);
          }
          if (data.attachments && data.attachments.length > 0) {
            setExamAttachments(data.attachments);
          }
          setIsTeacherLocked(true);
        }
      } catch (err: any) {
        if (!isCancelled) {
          setError(`Failed to load quiz: ${err?.message || 'Network error'}`);
        }
      } finally {
        if (!isCancelled) {
          setLoading(false);
        }
      }
    }

    load();
    return () => {
      isCancelled = true;
    };
  }, [testIdOrCode, initialQuestions, initialHeaderConfig]);

  useEffect(() => {
    if (!loading) {
      setIsSlowLoading(false);
      return;
    }
    const timer = setTimeout(() => setIsSlowLoading(true), 12000);
    return () => clearTimeout(timer);
  }, [loading]);

  // ─── 1-Second Waiting Room Countdown Tick (only while waiting for scheduledStartAt) ──
  useEffect(() => {
    if (!isQuizPaused || scheduleBlockStatus !== 'scheduled' || hasStarted || isSubmitted) {
      return;
    }
    setWaitingTickNowMs(Date.now());
    const interval = setInterval(() => setWaitingTickNowMs(Date.now()), 1000);
    return () => clearInterval(interval);
  }, [isQuizPaused, scheduleBlockStatus, hasStarted, isSubmitted]);

  // ─── Sync Admin Emergency Save Button Visibility from Cloud & Custom Events ──
  useEffect(() => {
    if (hasActiveTeacherSession()) {
      loadAndSyncEmergencyExamButtonVisibility().then((hide) => {
        setHideEmergencyExamButton((prev) => prev || hide);
      });
    }

    const handleVisibilityUpdate = (e: Event) => {
      const custom = e as CustomEvent<{ hideEmergencyExamButton?: boolean }>;
      if (custom.detail?.hideEmergencyExamButton !== undefined) {
        setHideEmergencyExamButton(custom.detail.hideEmergencyExamButton);
      }
    };
    window.addEventListener('emergency_exam_button_visibility_updated', handleVisibilityUpdate);
    return () => window.removeEventListener('emergency_exam_button_visibility_updated', handleVisibilityUpdate);
  }, []);

  // ─── 2. Violation Logger & Invigilator Lock Gate (Multi-Tier Policy) ──────
  const logViolation = useCallback(
    (
      type: ViolationRecord['type'],
      detail: string,
      options?: { skipLock?: boolean; customStatus?: StudentExamStatus }
    ) => {
      if (
        !hasStarted ||
        isSubmitted ||
        isSubmittedRef.current ||
        isGrading ||
        isSubmittingRef.current ||
        !securityEnabled ||
        isFinalSecurityLock
      ) {
        return;
      }

      const nowIso = new Date().toISOString();
      const elapsedExamSeconds = startTime ? Math.max(0, Math.floor((Date.now() - startTime) / 1000)) : 0;
      const rec: ViolationRecord = { type, timestamp: nowIso, detail, elapsedExamSeconds };

      setViolations((prev) => [...prev, rec]);

      // R3: Tiers only apply in exam mode with security enabled
      if (!isExamMode || !securityEnabled) {
        setSecurityAlert(`⚠️ SECURITY NOTICE: ${detail} (Recorded at ${formatProctorTimestamp(nowIso)})`);
        return;
      }

      const shouldLock = requireTeacherUnlock && isExamMode && !options?.skipLock;
      const finalStrikeLimit = securityTiers[securityTiers.length - 1]?.strikeCount || 4;
      const emitStudentViolationAndAudit = (
        telemetry: ProctorStudentState,
        auditEvent: { type: string; detail: string; severity: 'info' | 'warning' | 'critical' }
      ) => {
        if (!resolvedQuizCode) return;
        const proof = heartbeatProofRef.current;
        const enrichedTelemetry: ProctorStudentState = {
          ...telemetry,
          draftKey: telemetry.draftKey || proof.draftKey,
          heartbeatKey: telemetry.heartbeatKey || proof.heartbeatKey,
        };
        const eventId = `evt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        sendStudentViolation(resolvedQuizCode, enrichedTelemetry, { id: eventId, ...auditEvent });
        const nowMs = Date.now();
        const lastAuditMs = lastStudentAuditWriteByTypeRef.current[auditEvent.type] || 0;
        if (nowMs - lastAuditMs >= 3000) {
          lastStudentAuditWriteByTypeRef.current[auditEvent.type] = nowMs;
          recordProctorAuditEvent({
            id: eventId,
            quizCode: resolvedQuizCode,
            studentId: sessionHash,
            studentName: candidateName || 'Candidate',
            candidateNumber,
            candidateClass,
            eventType: auditEvent.type,
            severity: auditEvent.severity,
            detail: auditEvent.detail,
            actor: 'student',
            createdAt: nowIso,
          });
        }
      };

      // If skipLock is requested (e.g. initial 5s fullscreen grace warning), broadcast telemetry without strike count increment
      if (!shouldLock) {
        emitStudentViolationAndAudit(
          {
            studentId: sessionHash,
            studentName: candidateName || 'Candidate',
            candidateNumber,
            candidateClass,
            status: options?.customStatus || 'warning',
            answeredCount: quizStats.answeredItems,
            totalQuestions: quizStats.totalItems,
            currentIndex: currentIndex + 1,
            timeLeftSeconds: timeLeft,
            violationsCount: violations.length + 1,
            strikeCount,
            currentTierName: activeLockedTier?.name,
            currentTierAction: activeLockedTier?.action,
            totalPenaltySeconds,
            autoSubmittedBySecurity: isFinalSecurityLock,
            lastViolation: detail,
            lockReason: undefined,
            multiMonitorDetected,
            lastHeartbeat: Date.now(),
            exceededMaxViolations: false,
            maxViolations: finalStrikeLimit,
            quizCode: resolvedQuizCode,
            quizTitle: title,
            recentViolations: [...violations, rec].map((v) => ({
              timestamp: v.timestamp,
              detail: v.detail,
              type: v.type,
            })),
          },
          {
            type,
            detail,
            severity: 'warning',
          }
        );
        setSecurityAlert(`⚠️ SECURITY NOTICE: ${detail} (Recorded at ${formatProctorTimestamp(nowIso)})`);
        return;
      }

      // R1 (Lock guard) & R2 (Burst coalescing):
      const nowMs = Date.now();
      const shouldCount = shouldCountAsStrike({
        isLocked: isLockedByProctor || isFinalSecurityLock,
        nowMs,
        lastStrikeAtMs: lastStrikeAtRef.current,
      });

      if (!shouldCount) {
        // Log recorded in violations list above, but strike counter does not increment
        emitStudentViolationAndAudit(
          {
            studentId: sessionHash,
            studentName: candidateName || 'Candidate',
            candidateNumber,
            candidateClass,
            status: isLockedByProctor ? 'locked' : 'warning',
            answeredCount: quizStats.answeredItems,
            totalQuestions: quizStats.totalItems,
            currentIndex: currentIndex + 1,
            timeLeftSeconds: timeLeft,
            violationsCount: violations.length + 1,
            strikeCount,
            currentTierName: activeLockedTier?.name,
            currentTierAction: activeLockedTier?.action,
            totalPenaltySeconds,
            autoSubmittedBySecurity: isFinalSecurityLock,
            lastViolation: detail,
            lockReason: isLockedByProctor ? lockReason : undefined,
            multiMonitorDetected,
            lastHeartbeat: Date.now(),
            exceededMaxViolations: isFinalSecurityLock,
            maxViolations: finalStrikeLimit,
            quizCode: resolvedQuizCode,
            quizTitle: title,
            recentViolations: [...violations, rec].map((v) => ({
              timestamp: v.timestamp,
              detail: v.detail,
              type: v.type,
            })),
          },
          {
            type,
            detail: `[Logged] ${detail}`,
            severity: 'warning',
          }
        );
        return;
      }

      // Increment strikes
      const newStrike = strikeCount + 1;
      lastStrikeAtRef.current = nowMs;
      setStrikeCount(newStrike);

      const matchedTier = resolveTierForStrike(securityTiers, newStrike);
      const tierAction: SecurityTierAction = matchedTier?.action || 'warning';
      const tierName = matchedTier?.name || `Strike ${newStrike}`;

      const tierEvent: SecurityTierEvent = {
        strike: newStrike,
        tierId: matchedTier?.id || `tier_${newStrike}`,
        tierName,
        action: tierAction,
        penaltyMinutes: tierAction === 'time_penalty' ? (matchedTier?.penaltyMinutes || 0) : 0,
        deductedSeconds: tierAction === 'time_penalty' ? (matchedTier?.penaltyMinutes || 0) * 60 : 0,
        timestamp: nowIso,
        violationDetail: detail,
      };
      setTierHistory((prev) => [...prev, tierEvent]);

      if (tierAction === 'warning') {
        setIsLockedByProctor(true);
        setActiveLockedTier(matchedTier);
        const reason = `[${tierName}] ${detail}. Invigilator PIN required to resume (no time penalty).`;
        setLockReason(reason);
        setLockTime(nowIso);
        setPinError(null);
        setPinInput('');

        emitStudentViolationAndAudit(
          {
            studentId: sessionHash,
            studentName: candidateName || 'Candidate',
            candidateNumber,
            candidateClass,
            status: 'locked',
            answeredCount: quizStats.answeredItems,
            totalQuestions: quizStats.totalItems,
            currentIndex: currentIndex + 1,
            timeLeftSeconds: timeLeft,
            violationsCount: violations.length + 1,
            strikeCount: newStrike,
            currentTierName: tierName,
            currentTierAction: tierAction,
            totalPenaltySeconds,
            autoSubmittedBySecurity: false,
            lastViolation: detail,
            lockReason: reason,
            multiMonitorDetected,
            lastHeartbeat: Date.now(),
            exceededMaxViolations: false,
            maxViolations: finalStrikeLimit,
            quizCode: resolvedQuizCode,
            quizTitle: title,
            recentViolations: [...violations, rec].map((v) => ({
              timestamp: v.timestamp,
              detail: v.detail,
              type: v.type,
            })),
          },
          {
            type,
            detail: `🚨 [${tierName}] ${detail}`,
            severity: 'critical',
          }
        );
      } else if (tierAction === 'time_penalty') {
        const penaltyMinutes = matchedTier?.penaltyMinutes || 5;
        const currentTarget = targetEndTime || (nowMs + timeLeft * 1000);
        const penaltyResult = applyTimePenalty({
          targetEndTime: currentTarget,
          nowMs,
          penaltyMinutes,
        });

        setTargetEndTime(penaltyResult.targetEndTime);
        setTimeLeft(penaltyResult.remainingSeconds);
        const newTotalPenalty = totalPenaltySeconds + penaltyResult.deductedSeconds;
        setTotalPenaltySeconds(newTotalPenalty);

        setIsLockedByProctor(true);
        setActiveLockedTier(matchedTier);
        const reason = `[${tierName}] ${detail}. Penalty: -${penaltyMinutes} min deducted. Invigilator PIN required.`;
        setLockReason(reason);
        setLockTime(nowIso);
        setPinError(null);
        setPinInput('');

        emitStudentViolationAndAudit(
          {
            studentId: sessionHash,
            studentName: candidateName || 'Candidate',
            candidateNumber,
            candidateClass,
            status: 'locked',
            answeredCount: quizStats.answeredItems,
            totalQuestions: quizStats.totalItems,
            currentIndex: currentIndex + 1,
            timeLeftSeconds: penaltyResult.remainingSeconds,
            violationsCount: violations.length + 1,
            strikeCount: newStrike,
            currentTierName: tierName,
            currentTierAction: tierAction,
            totalPenaltySeconds: newTotalPenalty,
            autoSubmittedBySecurity: false,
            lastViolation: detail,
            lockReason: reason,
            multiMonitorDetected,
            lastHeartbeat: Date.now(),
            exceededMaxViolations: false,
            maxViolations: finalStrikeLimit,
            quizCode: resolvedQuizCode,
            quizTitle: title,
            recentViolations: [...violations, rec].map((v) => ({
              timestamp: v.timestamp,
              detail: v.detail,
              type: v.type,
            })),
          },
          {
            type,
            detail: `🚨 [${tierName}] ${detail} (-${penaltyMinutes}m deducted)`,
            severity: 'critical',
          }
        );
      } else if (tierAction === 'auto_submit') {
        setIsFinalSecurityLock(true);
        setIsLockedByProctor(true);
        setActiveLockedTier(matchedTier);
        const reason = `[${tierName}] Final security violation limit reached (${newStrike} strikes). Assessment automatically locked and submitted.`;
        setLockReason(reason);
        setLockTime(nowIso);

        emitStudentViolationAndAudit(
          {
            studentId: sessionHash,
            studentName: candidateName || 'Candidate',
            candidateNumber,
            candidateClass,
            status: 'submitted',
            answeredCount: quizStats.answeredItems,
            totalQuestions: quizStats.totalItems,
            currentIndex: currentIndex + 1,
            timeLeftSeconds: 0,
            violationsCount: violations.length + 1,
            strikeCount: newStrike,
            currentTierName: tierName,
            currentTierAction: tierAction,
            totalPenaltySeconds,
            autoSubmittedBySecurity: true,
            lastViolation: detail,
            lockReason: reason,
            multiMonitorDetected,
            lastHeartbeat: Date.now(),
            exceededMaxViolations: true,
            maxViolations: finalStrikeLimit,
            quizCode: resolvedQuizCode,
            quizTitle: title,
            recentViolations: [...violations, rec].map((v) => ({
              timestamp: v.timestamp,
              detail: v.detail,
              type: v.type,
            })),
          },
          {
            type: 'exceeded_limit',
            detail: `🛑 FINAL VIOLATION: ${tierName} - Exam Auto-Submitted`,
            severity: 'critical',
          }
        );

        if (submitExamRef.current) {
          submitExamRef.current();
        }
      }
    },
    [
      hasStarted,
      isSubmitted,
      isGrading,
      securityEnabled,
      isExamMode,
      startTime,
      resolvedQuizCode,
      title,
      sessionHash,
      candidateName,
      candidateNumber,
      candidateClass,
      quizStats.answeredItems,
      quizStats.totalItems,
      currentIndex,
      timeLeft,
      targetEndTime,
      violations,
      multiMonitorDetected,
      securityTiers,
      strikeCount,
      totalPenaltySeconds,
      isLockedByProctor,
      isFinalSecurityLock,
      activeLockedTier,
      lockReason,
    ]
  );

  const logViolationRef = useRef(logViolation);
  logViolationRef.current = logViolation;

  // ─── Dedicated 1-Time 5-Second Grace Recovery Countdown ───────────────────
  useEffect(() => {
    if (!isFullscreenGraceActive || isFullscreenActive) {
      return;
    }

    const durationMs = 5000;
    const startTime = Date.now();
    setFullscreenGraceSecondsLeft(5);

    const interval = setInterval(() => {
      const elapsedMs = Date.now() - startTime;
      const remainingSec = Math.max(0, Math.ceil((durationMs - elapsedMs) / 1000));
      setFullscreenGraceSecondsLeft(remainingSec);
      if (remainingSec <= 0) {
        clearInterval(interval);
      }
    }, 250);

    const timeout = setTimeout(() => {
      clearInterval(interval);
      setIsFullscreenGraceActive(false);

      // If still not in fullscreen after 5 seconds, enforce hard teacher PIN lock
      if (!document.fullscreenElement && requireTeacherUnlock) {
        const nowIso = new Date().toISOString();
        setIsLockedByProctor(true);
        setLockReason('Fullscreen grace period (5s) expired without returning. Invigilator PIN required.');
        setLockTime(nowIso);
        setPinError(null);
        setPinInput('');
        logViolationRef.current(
          'fullscreen_exit',
          'Fullscreen grace period (5s) expired without returning. Invigilator PIN required.',
          { skipLock: false, customStatus: 'locked' }
        );
      }
    }, durationMs);

    return () => {
      clearInterval(interval);
      clearTimeout(timeout);
    };
  }, [isFullscreenGraceActive, isFullscreenActive, requireTeacherUnlock]);

  const handleUnlockWithPin = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (isUnlocking || isFinalSecurityLock) return;
    const entered = pinInput.trim();

    if (!entered) {
      setPinError('Please enter the Teacher / Proctor PIN.');
      return;
    }

    setIsUnlocking(true);
    const pinCheck = await verifyTeacherUnlockPinDetailed(resolvedQuizCode, entered, teacherPinHash);
    if (!pinCheck.valid) {
      setIsUnlocking(false);
      setPinError(
        pinCheck.unreachable
          ? '⚠️ Unable to reach examiner server to verify Teacher PIN. Check connection and try again.'
          : '❌ Incorrect Teacher PIN. Please have the exam invigilator verify and re-enter.'
      );
      return;
    }

    // Wipe PIN state immediately before unmounting the modal so no DOM value remains
    setPinInput('');
    setPinError(null);
    requestAnimationFrame(() => {
      setTimeout(async () => {
        const unlockClock = resolveUnlockClock({
          targetEndTime: targetEndTime || (Date.now() + timeLeft * 1000),
          nowMs: Date.now(),
          graceSeconds: PENALTY_GRACE_SECONDS,
        });
        if (unlockClock.graceApplied) {
          setTargetEndTime(unlockClock.targetEndTime);
          setTimeLeft(unlockClock.remainingSeconds);
          setSecurityAlert('🔓 Exam unlocked. 30-second grace period granted to finalize answers before automatic submission.');
        } else {
          setSecurityAlert('✅ Exam unlocked by invigilator. Please remain focused in fullscreen.');
        }
        setIsLockedByProctor(false);
        setActiveLockedTier(null);
        setLockReason('');
        setLockTime('');
        setIsUnlocking(false);
        setTimeout(() => setSecurityAlert(null), 5000);

        // Re-enter Fullscreen on unlock
        await requestSecureFullscreen();
      }, 250);
    });
  };

  // ─── 2B. Browser History Trap (Prevents 2-finger touchpad horizontal overscroll back/forward) ───
  // Three stacked guard entries + forward lock. A fast double-swipe pops two entries in one
  // compositor motion, so a single dummy entry is not enough: the cushion absorbs the second
  // pop before the app can unmount. See touchscreen_browser_security_plan.md §Layer 3.
  useEffect(() => {
    if (!hasStarted || isSubmitted || isGrading || !securityEnabled) return;

    const seedGuardEntries = (count: number) => {
      for (let i = 0; i < count; i++) {
        try {
          window.history.pushState({ examGuard: true }, '', window.location.href);
        } catch {
          break;
        }
      }
    };

    seedGuardEntries(3);

    let lastPopAt = 0;
    const handlePopState = () => {
      if (isSubmittingRef.current || isSubmitted || isSubmittedRef.current) return;

      const now = Date.now();
      const rapid = isRapidPop(now, lastPopAt);
      lastPopAt = now;
      // Any popstate here is a navigation attempt the student should not be able to complete.
      markGestureIntercepted();

      // Re-seed synchronously. On a rapid second pop the cushion is what stops the
      // browser from landing on the page before the exam.
      seedGuardEntries(guardEntriesToSeed(rapid));
      try {
        window.history.forward();
      } catch {
        /* forward lock is best-effort; the seeded entries are the real guard */
      }
    };

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [hasStarted, isSubmitted, isGrading, securityEnabled, markGestureIntercepted]);

  // ─── 2C. Hardware Gesture Shield (touchscreen edge swipe + trackpad two-finger) ───
  // Layer 1 & 2 of the plan: own the gesture before the compositor starts a back-navigation.
  useEffect(() => {
    if (!hasStarted || isSubmitted || isGrading || !securityEnabled) return;

    let startX = 0;
    let startY = 0;
    let startedAtEdge = false;

    const handleTouchStart = (event: TouchEvent) => {
      if (event.touches.length !== 1) {
        startedAtEdge = false;
        return;
      }
      const touch = event.touches[0];
      startX = touch.clientX;
      startY = touch.clientY;
      startedAtEdge = isEdgeTouchStart(startX, window.innerWidth);
    };

    const handleTouchMove = (event: TouchEvent) => {
      if (event.touches.length !== 1) return;
      const touch = event.touches[0];

      const target = event.target as HTMLElement | null;
      const insideHorizontalWidget = Boolean(
        target?.closest(
          'input[type="range"], .interactive-canvas, .drawing-scratchpad, .sq-scrollable-table, .overflow-x-auto',
        ),
      );

      const blocked = shouldBlockTouchMove({
        startX,
        startY,
        currentX: touch.clientX,
        currentY: touch.clientY,
        startedAtEdge,
        insideHorizontalWidget,
      });

      if (blocked) {
        if (event.cancelable) event.preventDefault();
        markGestureIntercepted();
      }
    };

    const handleWheel = (event: WheelEvent) => {
      const target = event.target as HTMLElement | null;
      const scroller = target?.closest('.sq-scrollable-table, .overflow-x-auto, pre, code') as HTMLElement | null;

      const blocked = shouldBlockWheel({
        deltaX: event.deltaX,
        deltaY: event.deltaY,
        insideScroller: Boolean(scroller),
        atLeftEdge: scroller ? scroller.scrollLeft <= 0 : false,
        atRightEdge: scroller ? scroller.scrollLeft + scroller.clientWidth >= scroller.scrollWidth - 1 : false,
      });

      if (blocked) {
        if (event.cancelable) event.preventDefault();
        markGestureIntercepted();
      }
    };

    const handleTouchEnd = () => {
      startedAtEdge = false;
    };

    window.addEventListener('touchstart', handleTouchStart, { passive: true });
    window.addEventListener('touchmove', handleTouchMove, { passive: false });
    window.addEventListener('touchend', handleTouchEnd, { passive: true });
    window.addEventListener('touchcancel', handleTouchEnd, { passive: true });
    window.addEventListener('wheel', handleWheel, { passive: false });

    return () => {
      window.removeEventListener('touchstart', handleTouchStart);
      window.removeEventListener('touchmove', handleTouchMove);
      window.removeEventListener('touchend', handleTouchEnd);
      window.removeEventListener('touchcancel', handleTouchEnd);
      window.removeEventListener('wheel', handleWheel);
    };
  }, [hasStarted, isSubmitted, isGrading, securityEnabled, markGestureIntercepted]);

  // ─── 3. Anti-Cheating & Clipboard Event Listeners ───────────────────────────
  useEffect(() => {
    if (!hasStarted || isSubmitted || isGrading || isSubmittingRef.current || !securityEnabled) return;

    // Assert hardware keyboard lock on mount if fullscreen is active
    const assertKeyboardLock = async () => {
      try {
        const ok = await enableKeyboardLock(EXAM_LOCKED_KEYS);
        setKeyboardLockAvailable(ok);
      } catch {
        setKeyboardLockAvailable(false);
      }
    };

    if (document.fullscreenElement) {
      assertKeyboardLock();
    }

    const recordViolation = (type: ViolationRecord['type'], detail: string) => {
      logViolationRef.current(type, detail);
    };

    // A. Tab switch / Visibility change
    const handleVisibilityChange = () => {
      if (!document.hidden || isSubmittingRef.current || isSubmitted || isSubmittedRef.current) return;
      // A navigation gesture we blocked can flip visibility for a frame — not a cheat attempt.
      if (wasRecentlyIntercepted(Date.now(), gestureGuardAtRef.current, 600)) return;
      recordViolation('tab_switch', 'Switched away from exam tab or minimized window');
    };

    // B. Window Blur & Focus Sanitization (Immediate violation & PIN lock on any focus loss)
    const handleWindowBlur = () => {
      if (isSubmittingRef.current || isSubmitted || isSubmittedRef.current || isGrading) return;
      // Layer 4: an intercepted edge-swipe / trackpad flick briefly blurs the window while the
      // browser aborts the gesture. Refocus instead of issuing a false cheating strike.
      if (wasRecentlyIntercepted(Date.now(), gestureGuardAtRef.current)) {
        requestAnimationFrame(() => {
          try { window.focus(); } catch { /* focus may be denied without a user gesture */ }
        });
        return;
      }
      recordViolation('window_blur', 'Exam window lost focus (Alt+Tab / App switch)');
    };

    const handleWindowFocus = () => {
      try {
        window.getSelection?.()?.removeAllRanges?.();
      } catch { /* ignore */ }
    };

    // C. Fullscreen change
    const handleFullscreenChange = () => {
      const isFull = !!document.fullscreenElement;
      setIsFullscreenActive(isFull);
      if (isFull) {
        assertKeyboardLock();
        setIsFullscreenGraceActive(false);
        setFullscreenGraceSecondsLeft(5);
        sendCurrentHeartbeatRef.current(true);
      } else {
        releaseKeyboardLock();
        if (hasStarted && !isSubmitted && !isSubmittedRef.current && !isGrading && !isSubmittingRef.current && isExamMode && securityEnabled) {
          const nextCount = (fullscreenExitCountRef.current || 0) + 1;
          fullscreenExitCountRef.current = nextCount;
          setFullscreenExitCount(nextCount);

          if (nextCount === 1) {
            // ── FIRST INCIDENT: Activate 5-Second Grace Recovery Window ──
            // Log as warning strike to proctor cockpit without immediate hard PIN lockout
            logViolationRef.current(
              'fullscreen_exit',
              'Exited fullscreen (1st incident — 5s grace period active)',
              { skipLock: true, customStatus: 'warning' }
            );
            setIsFullscreenGraceActive(true);
          } else {
            // ── SECOND OR SUBSEQUENT INCIDENT: Immediate Hard PIN Lockout ──
            setIsFullscreenGraceActive(false);
            logViolationRef.current(
              'fullscreen_exit',
              `Exited fullscreen (${nextCount}nd incident — invigilator PIN required)`,
              { skipLock: false, customStatus: 'locked' }
            );
          }
        }
      }
    };

    // Helper: checks if key event is Escape or F11 across all browser event representations
    const isEscapeOrF11 = (e: KeyboardEvent) =>
      e.key === 'Escape' ||
      e.key === 'F11' ||
      e.code === 'Escape' ||
      e.code === 'F11' ||
      e.keyCode === 27 ||
      e.keyCode === 122 ||
      e.which === 27 ||
      e.which === 122;

    // D. Keyboard Shortcut Trapping (Capture Phase)
    const handleKeyDown = (e: KeyboardEvent) => {
      // Rapid 1-key fullscreen recovery on overlay (Enter, Space, or F11)
      if (!isFullscreenActive && hasStarted && !isSubmitted && !isGrading) {
        if (e.key === 'Enter' || e.key === ' ' || e.code === 'Space' || e.key === 'F11' || e.code === 'F11') {
          e.preventDefault();
          e.stopPropagation();
          handleResumeFullscreen();
          return;
        }
      }

      // Handle Escape and F11 keys
      if (isEscapeOrF11(e)) {
        e.preventDefault();
        e.stopPropagation();

        // 1. If any reference modal, drawer, or dialog is open, Escape closes it cleanly without exiting fullscreen
        const modals = activeModalsRef.current;
        if (modals.zoomedImage) {
          setZoomedImage(null);
          return;
        }
        if (modals.showCalculator) {
          setShowCalculator(false);
          return;
        }
        if (modals.showPeriodicTable) {
          setShowPeriodicTable(false);
          return;
        }
        if (modals.showAttachmentModal) {
          setShowAttachmentModal(false);
          return;
        }
        if (modals.showScratchpad) {
          setShowScratchpad(false);
          return;
        }
        if (modals.showResourceBooklet) {
          setShowResourceBooklet(false);
          return;
        }
        if (modals.showSubmitModal) {
          setShowSubmitModal(false);
          return;
        }
        if (modals.showEmergencyExitModal) {
          setShowEmergencyExitModal(false);
          return;
        }

        // 2. If no modal is open, candidate is attempting to leave the exam view with Esc/F11
        const now = Date.now();
        if (now - lastBlockedExitAtRef.current > 3000) {
          lastBlockedExitAtRef.current = now;
          recordViolation('blocked_shortcut', 'Attempted to leave the exam view (Escape / F11 intercepted)');
        }
        return;
      }
      // Silently disable Windows and Copilot keys in Exam Mode (no warning screen)
      if (isExamMode && isWindowsOrCopilotKey(e)) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      // Block Alt+Left / Alt+Right (browser back/forward keyboard navigation)
      if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      // Block F12 (DevTools)
      if (e.key === 'F12') {
        e.preventDefault();
        recordViolation('blocked_shortcut', 'Attempted to open Developer Tools (F12)');
        return;
      }
      // Block Ctrl+Shift+I / Ctrl+Shift+J / Ctrl+Shift+C
      if (e.ctrlKey && e.shiftKey && (e.key === 'I' || e.key === 'i' || e.key === 'J' || e.key === 'j' || e.key === 'C' || e.key === 'c')) {
        e.preventDefault();
        e.stopPropagation();
        recordViolation('blocked_shortcut', 'Attempted to inspect page elements');
        return;
      }
      // Block Ctrl+P (Print), Ctrl+S (Save), Ctrl+U (View source)
      if (e.ctrlKey && (e.key === 'p' || e.key === 'P' || e.key === 's' || e.key === 'S' || e.key === 'u' || e.key === 'U')) {
        e.preventDefault();
        recordViolation('blocked_shortcut', `Attempted browser action (Ctrl+${e.key.toUpperCase()})`);
        return;
      }
      // Silently disable Ctrl+C / Cmd+C / Ctrl+Insert (Copy) in Exam Mode without showing warning screen
      if (isExamMode && isCopyShortcut(e)) {
        e.preventDefault();
        e.stopPropagation();
        flushClipboard();
        return;
      }
      // Silently disable Ctrl+V / Cmd+V / Shift+Insert (Paste) in Exam Mode without showing warning screen
      if (isExamMode && isPasteShortcut(e)) {
        e.preventDefault();
        e.stopPropagation();
        flushClipboard();
        return;
      }
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      if (isEscapeOrF11(e)) {
        e.preventDefault();
        e.stopPropagation();
      }
      if (isExamMode && isWindowsOrCopilotKey(e)) {
        e.preventDefault();
        e.stopPropagation();
      }
      if (isExamMode && (isCopyShortcut(e) || isPasteShortcut(e))) {
        e.preventDefault();
        e.stopPropagation();
      }
    };

    // E. Clipboard Event Interceptors
    const handleCopy = (e: ClipboardEvent) => {
      if (isExamMode) {
        e.preventDefault();
        e.stopPropagation();
        try {
          e.clipboardData?.setData('text/plain', '');
        } catch { }
        flushClipboard();
      }
    };

    const handleCut = (e: ClipboardEvent) => {
      if (isExamMode) {
        e.preventDefault();
        flushClipboard();
        recordViolation('blocked_shortcut', 'Cutting text is disabled during exam');
      }
    };

    const handlePaste = (e: ClipboardEvent) => {
      if (isExamMode) {
        e.preventDefault();
        e.stopPropagation();
        flushClipboard();
      }
    };

    // F. Native Mobile App Minimize / Background Event
    const handleMobileProctor = (e: Event) => {
      const customEvt = e as CustomEvent<{ reason?: string }>;
      if (!isSubmittingRef.current && !isSubmitted && !isSubmittedRef.current && !isGrading) {
        recordViolation('window_blur', customEvt.detail?.reason || 'Mobile app minimized or switched');
      }
    };

    // G. Prevent accidental unload/reload
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      if (!isSubmittingRef.current && !isSubmitted && !isSubmittedRef.current) {
        e.preventDefault();
        e.returnValue = 'You have an active exam in progress. Are you sure you want to leave?';
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('blur', handleWindowBlur);
    window.addEventListener('focus', handleWindowFocus);
    window.addEventListener('copy', handleCopy, { capture: true });
    document.addEventListener('copy', handleCopy, { capture: true });
    window.addEventListener('cut', handleCut);
    window.addEventListener('paste', handlePaste, { capture: true });
    document.addEventListener('paste', handlePaste, { capture: true });
    window.addEventListener('mobile-proctor-violation', handleMobileProctor);
    document.addEventListener('fullscreenchange', handleFullscreenChange);
    window.addEventListener('keydown', handleKeyDown, { capture: true });
    document.addEventListener('keydown', handleKeyDown, { capture: true });
    window.addEventListener('keyup', handleKeyUp, { capture: true });
    document.addEventListener('keyup', handleKeyUp, { capture: true });
    window.addEventListener('beforeunload', handleBeforeUnload);

    return () => {
      releaseKeyboardLock();
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('blur', handleWindowBlur);
      window.removeEventListener('focus', handleWindowFocus);
      window.removeEventListener('copy', handleCopy, { capture: true });
      document.removeEventListener('copy', handleCopy, { capture: true });
      window.removeEventListener('cut', handleCut);
      window.removeEventListener('paste', handlePaste, { capture: true });
      document.removeEventListener('paste', handlePaste, { capture: true });
      window.removeEventListener('mobile-proctor-violation', handleMobileProctor);
      document.removeEventListener('fullscreenchange', handleFullscreenChange);
      window.removeEventListener('keydown', handleKeyDown, { capture: true });
      document.removeEventListener('keydown', handleKeyDown, { capture: true });
      window.removeEventListener('keyup', handleKeyUp, { capture: true });
      document.removeEventListener('keyup', handleKeyUp, { capture: true });
      window.removeEventListener('beforeunload', handleBeforeUnload);
    };
  }, [hasStarted, isSubmitted, isGrading, securityEnabled, isExamMode]);

  // ─── 3B. Multi-Monitor / Extended Display Shield ────────────────────────────
  useEffect(() => {
    if (!hasStarted || isSubmitted || isGrading || !securityEnabled || !isExamMode || !enableMultiMonitorDetection) return;

    let isMounted = true;
    const checkMonitors = async () => {
      const res = await detectMultiMonitor();
      if (!isMounted) return;
      if (res.isMultiMonitor) {
        if (!multiMonitorDetected) {
          setMultiMonitorDetected(true);
          logViolation('multi_monitor', res.reason || 'Multiple displays / secondary monitor detected');
        }
      } else {
        if (multiMonitorDetected) {
          setMultiMonitorDetected(false);
        }
      }
    };

    checkMonitors();
    const interval = setInterval(checkMonitors, 8000);
    window.addEventListener('resize', checkMonitors);

    return () => {
      isMounted = false;
      clearInterval(interval);
      window.removeEventListener('resize', checkMonitors);
    };
  }, [hasStarted, isSubmitted, isGrading, securityEnabled, isExamMode, enableMultiMonitorDetection, multiMonitorDetected, logViolation]);

  // ─── 3C. Real-time Proctor Live Channel & Command Listener ─────────────────
  const executedCommandIdsRef = useRef<Set<string>>(new Set());
  const latestCommandStateRef = useRef({
    isFinalSecurityLock,
    targetEndTime,
    timeLeft,
    quizStats,
    currentIndex,
    violations,
    strikeCount,
    currentTierName: activeLockedTier?.name as string | undefined,
    currentTierAction: activeLockedTier?.action as SecurityTierAction | undefined,
    totalPenaltySeconds,
    candidateName,
    candidateNumber,
    candidateClass,
  });
  latestCommandStateRef.current = {
    isFinalSecurityLock,
    targetEndTime,
    timeLeft,
    quizStats,
    currentIndex,
    violations,
    strikeCount,
    currentTierName: activeLockedTier?.name,
    currentTierAction: activeLockedTier?.action,
    totalPenaltySeconds,
    candidateName,
    candidateNumber,
    candidateClass,
  };

  const heartbeatProofRef = useRef<{ draftKey?: string; heartbeatKey?: string }>({});

  useEffect(() => {
    if (!hasStarted || !resolvedQuizCode) return;
    let cancelled = false;
    void getActiveStudentHeartbeatProof(
      resolvedQuizCode,
      candidateName || 'Candidate',
      studentPinInput || undefined,
      candidateClass
    )
      .then((proof) => {
        if (!cancelled) {
          heartbeatProofRef.current = proof;
          setTimeout(() => sendCurrentHeartbeatRef.current(), 50);
        }
      })
      .catch(() => { });
    return () => {
      cancelled = true;
    };
  }, [hasStarted, resolvedQuizCode, candidateName, studentPinInput, candidateClass]);

  useEffect(() => {
    if (!hasStarted || !resolvedQuizCode) return;

    const initialTelemetry: ProctorStudentState = {
      studentId: sessionHash,
      studentName: candidateName || 'Candidate',
      candidateNumber: candidateNumber || '',
      candidateClass: candidateClass || '',
      draftKey: heartbeatProofRef.current.draftKey,
      heartbeatKey: heartbeatProofRef.current.heartbeatKey,
      status: isSubmitted ? 'submitted' : isLockedByProctor ? 'locked' : 'active',
      answeredCount: quizStats.answeredItems,
      totalQuestions: quizStats.totalItems,
      currentIndex: currentIndex + 1,
      timeLeftSeconds: isSubmitted ? 0 : timeLeft,
      violationsCount: violations.length,
      strikeCount,
      currentTierName: activeLockedTier?.name,
      currentTierAction: activeLockedTier?.action,
      totalPenaltySeconds,
      autoSubmittedBySecurity: isFinalSecurityLock,
      lastViolation: violations[violations.length - 1]?.detail,
      lockReason: isLockedByProctor ? lockReason : undefined,
      multiMonitorDetected,
      deviceOS: typeof navigator !== 'undefined' ? (navigator.userAgent.includes('Mobile') ? 'Mobile' : 'Desktop') : 'Web',
      lastHeartbeat: Date.now(),
      quizCode: resolvedQuizCode,
      quizTitle: title,
      recentViolations: violations.map((v) => ({
        timestamp: v.timestamp,
        detail: v.detail,
        type: v.type,
      })),
    };

    const handleCommand = (cmd: ProctorCommand) => {
      if (!cmd || !isAllowedProctorCommand(cmd.type)) return;
      if (!claimCommandId(executedCommandIdsRef.current, cmd.id)) return;
      const live = latestCommandStateRef.current;

      if (cmd.type === 'unlock') {
        if (isFinalSecurityLockRef.current || live.isFinalSecurityLock) return;
        const unlockClock = resolveUnlockClock({
          targetEndTime: live.targetEndTime || (Date.now() + live.timeLeft * 1000),
          nowMs: Date.now(),
          graceSeconds: PENALTY_GRACE_SECONDS,
        });
        if (unlockClock.graceApplied) {
          setTargetEndTime(unlockClock.targetEndTime);
          setTimeLeft(unlockClock.remainingSeconds);
          setSecurityAlert('🔓 Exam unlocked. 30-second grace period granted to finalize answers before automatic submission.');
        } else {
          setSecurityAlert('✅ Examination remotely unlocked by invigilator. Please remain focused.');
        }
        setIsLockedByProctor(false);
        setActiveLockedTier(null);
        setLockReason('');
        setLockTime('');
        setPinInput('');
        setPinError(null);
        setFullscreenExitCount(0);
        fullscreenExitCountRef.current = 0;
        setIsFullscreenGraceActive(false);
        setFullscreenGraceSecondsLeft(5);
        setTimeout(() => setSecurityAlert(null), 5000);
        requestSecureFullscreen().catch(() => { });
        setTimeout(() => sendCurrentHeartbeatRef.current(), 100);
      } else if (cmd.type === 'add_time') {
        const addedMinutes = clampAddTimeMinutes(cmd.minutes);
        const extraSec = addedMinutes * 60;
        setTimeLeft((prev) => prev + extraSec);
        setTargetEndTime((prev) => (prev ? prev + extraSec * 1000 : Date.now() + extraSec * 1000));
        setSecurityAlert(`⏱️ TIME EXTENSION: Invigilator granted +${addedMinutes} minutes extra time.`);
        setTimeout(() => setSecurityAlert(null), 7000);
        setTimeout(() => sendCurrentHeartbeatRef.current(), 100);
      } else if (cmd.type === 'force_submit') {
        setSecurityAlert('🛑 Examination submission requested by invigilator.');
        // Notify proctor channel immediately of forced submission using live state ref
        const submitTelemetry: ProctorStudentState = {
          studentId: sessionHash,
          studentName: live.candidateName || 'Candidate',
          candidateNumber: live.candidateNumber || '',
          candidateClass: live.candidateClass || '',
          draftKey: heartbeatProofRef.current.draftKey,
          heartbeatKey: heartbeatProofRef.current.heartbeatKey,
          status: 'submitted',
          answeredCount: live.quizStats.answeredItems,
          totalQuestions: live.quizStats.totalItems,
          currentIndex: live.currentIndex + 1,
          timeLeftSeconds: 0,
          violationsCount: live.violations.length,
          strikeCount: live.strikeCount,
          currentTierName: live.currentTierName,
          currentTierAction: live.currentTierAction,
          totalPenaltySeconds: live.totalPenaltySeconds,
          autoSubmittedBySecurity: false,
          lastViolation: live.violations[live.violations.length - 1]?.detail,
          lockReason: undefined,
          multiMonitorDetected: false,
          deviceOS: typeof navigator !== 'undefined' ? (navigator.userAgent.includes('Mobile') ? 'Mobile' : 'Desktop') : 'Web',
          lastHeartbeat: Date.now(),
          quizCode: resolvedQuizCode,
          quizTitle: title,
          recentViolations: live.violations.map((v) => ({
            timestamp: v.timestamp,
            detail: v.detail,
            type: v.type,
          })),
        };
        sendStudentHeartbeat(submitTelemetry);
        sendStudentViolation(resolvedQuizCode, submitTelemetry, {
          type: 'submitted',
          detail: 'Examination submitted (forced by invigilator)',
          severity: 'info',
        });
        submitExamRef.current();
      } else if (cmd.type === 'pardon') {
        if (isFinalSecurityLockRef.current || live.isFinalSecurityLock) return;
        setViolations([]);
        setStrikeCount(0);
        lastStrikeAtRef.current = null;
        setActiveLockedTier(null);
        const unlockClock = resolveUnlockClock({
          targetEndTime: live.targetEndTime || (Date.now() + live.timeLeft * 1000),
          nowMs: Date.now(),
          graceSeconds: PENALTY_GRACE_SECONDS,
        });
        if (unlockClock.graceApplied) {
          setTargetEndTime(unlockClock.targetEndTime);
          setTimeLeft(unlockClock.remainingSeconds);
        }
        setIsLockedByProctor(false);
        setLockReason('');
        setLockTime('');
        setPinInput('');
        setPinError(null);
        setFullscreenExitCount(0);
        fullscreenExitCountRef.current = 0;
        setIsFullscreenGraceActive(false);
        setFullscreenGraceSecondsLeft(5);
        setSecurityAlert('✅ Security strikes pardoned and reset to 0 by invigilator (time penalty retained). Please stay in fullscreen.');
        setTimeout(() => setSecurityAlert(null), 5000);
        requestSecureFullscreen().catch(() => { });
        setTimeout(() => sendCurrentHeartbeatRef.current(), 100);
      } else if (cmd.type === 'announcement') {
        const cleanMsg = sanitizeAnnouncement(cmd.message);
        setTeacherAnnouncement(cleanMsg || null);
      }
    };

    joinProctorSession(resolvedQuizCode, initialTelemetry, {
      onCommandReceived: handleCommand,
      onSyncRequested: () => {
        // Spread 200-way sync replies across 200ms - 8000ms to prevent WebSocket/REST fallback drops
        const jitterMs = Math.floor(Math.random() * 7800) + 200;
        setTimeout(() => {
          sendCurrentHeartbeatRef.current(true);
        }, jitterMs);
      },
    });

    return () => {
      leaveProctorSession();
    };
  }, [hasStarted, resolvedQuizCode, sessionHash]);

  // Use a ref to always hold the freshest state without triggering re-renders in the interval
  const latestStateForHeartbeat = useRef({
    isSubmitted,
    isGrading,
    isSubmitting: isSubmittingRef.current,
    syncStatus,
    isLockedByProctor,
    lockedSince: lockedSinceMsRef.current,
    lockReason,
    multiMonitorDetected,
    documentHidden: typeof document !== 'undefined' ? document.hidden : false,
    quizStats,
    currentIndex,
    timeLeft,
    violations,
    maxViolations,
    strikeCount,
    currentTierName: activeLockedTier?.name as string | undefined,
    currentTierAction: activeLockedTier?.action as SecurityTierAction | undefined,
    totalPenaltySeconds,
    autoSubmittedBySecurity: isFinalSecurityLock,
  });

  useEffect(() => {
    latestStateForHeartbeat.current = {
      isSubmitted,
      isGrading,
      isSubmitting: isSubmittingRef.current,
      syncStatus,
      isLockedByProctor,
      lockedSince: lockedSinceMsRef.current,
      lockReason,
      multiMonitorDetected,
      documentHidden: typeof document !== 'undefined' ? document.hidden : false,
      quizStats,
      currentIndex,
      timeLeft,
      violations,
      maxViolations,
      strikeCount,
      currentTierName: activeLockedTier?.name,
      currentTierAction: activeLockedTier?.action,
      totalPenaltySeconds,
      autoSubmittedBySecurity: isFinalSecurityLock,
    };
  });

  const lastHeartbeatSentAtRef = useRef<number>(0);

  const sendCurrentHeartbeat = useCallback((fullSync = false) => {
    if (!hasStarted || !resolvedQuizCode) return;
    const s = latestStateForHeartbeat.current;
    const isSubmittingOrFinished = s.isSubmitted || s.isGrading || s.isSubmitting;

    const currentStatus: StudentExamStatus = isSubmittingOrFinished
      ? 'submitted'
      : s.isLockedByProctor
        ? 'locked'
        : s.documentHidden
          ? 'warning'
          : 'active';

    const isExceeded = s.autoSubmittedBySecurity || (s.maxViolations > 0 && s.violations.length >= s.maxViolations);
    const violationsList = recentViolationsSlice(s.violations, false, fullSync ? 20 : 5);

    lastHeartbeatSentAtRef.current = Date.now();
    sendStudentHeartbeat({
      studentId: sessionHash,
      studentName: candidateName || 'Candidate',
      candidateNumber: candidateNumber || '',
      candidateClass: candidateClass || '',
      draftKey: heartbeatProofRef.current.draftKey,
      heartbeatKey: heartbeatProofRef.current.heartbeatKey,
      status: currentStatus,
      answeredCount: s.quizStats.answeredItems,
      totalQuestions: s.quizStats.totalItems,
      currentIndex: s.currentIndex + 1,
      timeLeftSeconds: isSubmittingOrFinished ? 0 : s.timeLeft,
      violationsCount: s.violations.length,
      strikeCount: s.strikeCount,
      currentTierName: s.currentTierName,
      currentTierAction: s.currentTierAction,
      totalPenaltySeconds: s.totalPenaltySeconds,
      autoSubmittedBySecurity: s.autoSubmittedBySecurity,
      lastViolation: s.violations[s.violations.length - 1]?.detail,
      lockReason: s.isLockedByProctor ? s.lockReason : undefined,
      lockedSince: s.isLockedByProctor ? s.lockedSince : undefined,
      multiMonitorDetected: isSubmittingOrFinished ? false : s.multiMonitorDetected,
      deviceOS: typeof navigator !== 'undefined' ? (navigator.userAgent.includes('Mobile') ? 'Mobile' : 'Desktop') : 'Web',
      lastHeartbeat: Date.now(),
      exceededMaxViolations: isExceeded,
      maxViolations: s.maxViolations,
      quizCode: resolvedQuizCode,
      quizTitle: title,
      submissionSyncStatus: isSubmittingOrFinished
        ? (s.syncStatus === 'synced' || s.syncStatus === 'offline_failed'
          ? s.syncStatus
          : 'syncing')
        : undefined,
      recentViolations: violationsList.map((v) => ({
        timestamp: v.timestamp,
        detail: v.detail,
        type: v.type,
      })),
    });
  }, [hasStarted, resolvedQuizCode, sessionHash, candidateName, candidateNumber, candidateClass, title]);

  sendCurrentHeartbeatRef.current = sendCurrentHeartbeat;

  // 1. Periodic Heartbeat (20-26s with randomized jitter, well under the 45s offline sweep)
  useEffect(() => {
    if (!hasStarted || isSubmitted) return;
    let timeoutId: any;
    let isCancelled = false;

    const scheduleNextHeartbeat = (baseDelay?: number) => {
      const delay = (baseDelay ?? 20000) + Math.floor(Math.random() * 6000);
      timeoutId = setTimeout(() => {
        if (isCancelled) return;
        const sinceLast = Date.now() - lastHeartbeatSentAtRef.current;
        if (lastHeartbeatSentAtRef.current > 0 && sinceLast < 15000) {
          scheduleNextHeartbeat(Math.max(8000, 20000 - sinceLast));
          return;
        }
        sendCurrentHeartbeat();
        scheduleNextHeartbeat();
      }, delay);
    };

    scheduleNextHeartbeat();

    return () => {
      isCancelled = true;
      clearTimeout(timeoutId);
    };
  }, [hasStarted, isSubmitted, sendCurrentHeartbeat]);

  // 2. Reactive Heartbeat — urgent state changes (submit, lock, violations, multi-monitor) go out
  //    within 400ms so invigilators see them immediately.
  useEffect(() => {
    if (!hasStarted) return;
    const timer = setTimeout(() => {
      sendCurrentHeartbeat();
    }, 400);
    return () => clearTimeout(timer);
  }, [
    hasStarted,
    isSubmitted,
    isGrading,
    syncStatus,
    isLockedByProctor,
    violations.length,
    multiMonitorDetected,
    sendCurrentHeartbeat
  ]);

  // 2B. Progress Heartbeat — question navigation / answer counts are coalesced into at most one
  //     broadcast per PROGRESS_HEARTBEAT_MIN_GAP_MS (+ jitter). A whole room clicking through
  //     questions at once otherwise bursts past the Realtime messages-per-second limit.
  const progressHeartbeatTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastProgressHeartbeatAtRef = useRef<number>(0);

  useEffect(() => {
    if (!hasStarted || isSubmitted) return;
    // A send is already scheduled; it reads the freshest state when it fires.
    if (progressHeartbeatTimerRef.current) return;

    const PROGRESS_HEARTBEAT_MIN_GAP_MS = 15000;
    const elapsed = Date.now() - lastProgressHeartbeatAtRef.current;
    const delay =
      Math.max(400, PROGRESS_HEARTBEAT_MIN_GAP_MS - elapsed) + Math.floor(Math.random() * 1500);

    progressHeartbeatTimerRef.current = setTimeout(() => {
      progressHeartbeatTimerRef.current = null;
      lastProgressHeartbeatAtRef.current = Date.now();
      sendCurrentHeartbeatRef.current();
    }, delay);
  }, [hasStarted, isSubmitted, quizStats.answeredItems, currentIndex]);

  useEffect(() => {
    return () => {
      if (progressHeartbeatTimerRef.current) {
        clearTimeout(progressHeartbeatTimerRef.current);
        progressHeartbeatTimerRef.current = null;
      }
    };
  }, []);

  // ─── 3. Question Navigation & Dwell Time Telemetry (Feature 5) ─────────────
  useEffect(() => {
    if (!hasStarted || isSubmitted) return;

    const now = Date.now();
    const prevIdx = activeQuestionIndexRef.current;
    const dwell = isWindowActiveRef.current
      ? Math.max(0, (now - currentQuestionEnterTimeRef.current) / 1000)
      : 0;

    // Accumulate dwell into previous question
    if (questionTimeMapRef.current[prevIdx]) {
      questionTimeMapRef.current[prevIdx].totalDwellSeconds += dwell;
    } else {
      const firstVisit = startTime ? Math.max(0, Math.floor((now - startTime) / 1000)) : 0;
      questionTimeMapRef.current[prevIdx] = {
        totalDwellSeconds: dwell,
        visitCount: 1,
        firstVisitElapsedSeconds: firstVisit,
        lastVisitElapsedSeconds: firstVisit,
      };
    }

    // Initialize or increment new question entry
    const currentElapsed = startTime ? Math.max(0, Math.floor((now - startTime) / 1000)) : 0;
    if (questionTimeMapRef.current[currentIndex]) {
      questionTimeMapRef.current[currentIndex].visitCount += 1;
      questionTimeMapRef.current[currentIndex].lastVisitElapsedSeconds = currentElapsed;
    } else {
      questionTimeMapRef.current[currentIndex] = {
        totalDwellSeconds: 0,
        visitCount: 1,
        firstVisitElapsedSeconds: currentElapsed,
        lastVisitElapsedSeconds: currentElapsed,
      };
    }

    activeQuestionIndexRef.current = currentIndex;
    currentQuestionEnterTimeRef.current = now;
  }, [currentIndex, hasStarted, isSubmitted, startTime]);

  // Window Focus Dwell Pause Guard
  useEffect(() => {
    if (!hasStarted || isSubmitted) return;

    const handleFocus = () => {
      isWindowActiveRef.current = true;
      currentQuestionEnterTimeRef.current = Date.now();
    };

    const handleBlur = () => {
      const now = Date.now();
      const dwell = Math.max(0, (now - currentQuestionEnterTimeRef.current) / 1000);
      const currIdx = activeQuestionIndexRef.current;
      if (questionTimeMapRef.current[currIdx]) {
        questionTimeMapRef.current[currIdx].totalDwellSeconds += dwell;
      }
      isWindowActiveRef.current = false;
    };

    window.addEventListener('focus', handleFocus);
    window.addEventListener('blur', handleBlur);
    return () => {
      window.removeEventListener('focus', handleFocus);
      window.removeEventListener('blur', handleBlur);
    };
  }, [hasStarted, isSubmitted]);

  // Global Diagram Drag Blocker (Feature 6)
  useEffect(() => {
    if (!securityEnabled || !hasStarted || isSubmitted) return;
    const handleDragStart = (e: DragEvent) => {
      e.preventDefault();
    };
    window.addEventListener('dragstart', handleDragStart);
    return () => {
      window.removeEventListener('dragstart', handleDragStart);
    };
  }, [securityEnabled, hasStarted, isSubmitted]);

  // Answer Change Forensic Logger (Feature 3)
  const recordAnswerChange = useCallback(
    (qIndex: number, prevAns: string | number | undefined, newAns: string | number) => {
      const prevStr = prevAns !== undefined && prevAns !== null ? String(prevAns) : '';
      const newStr = newAns !== undefined && newAns !== null ? String(newAns) : '';
      if (prevStr === newStr) return;

      const truncatePreview = (raw: string | number | undefined): string | number => {
        if (typeof raw === 'number') return raw;
        const s = raw !== undefined && raw !== null ? String(raw) : '';
        return s.length > 240 ? `${s.slice(0, 220)}… (${s.length} chars)` : s;
      };

      const now = Date.now();
      const timeSinceLastActionMs = now - lastAnswerActionTimeRef.current;
      lastAnswerActionTimeRef.current = now;

      const q = questions[qIndex];
      const qId = String(q?.id || `q_${qIndex}`);
      const elapsedExamSeconds = startTime ? Math.max(0, Math.floor((now - startTime) / 1000)) : 0;

      const history = answerChangeHistoryRef.current;
      let perQuestionCount = 0;
      let oldestForQuestionIdx = -1;
      for (let i = 0; i < history.length; i++) {
        if (history[i].questionId === qId || history[i].questionIndex === qIndex) {
          perQuestionCount++;
          if (oldestForQuestionIdx === -1) oldestForQuestionIdx = i;
        }
      }
      if (perQuestionCount >= 30 && oldestForQuestionIdx !== -1) {
        history.splice(oldestForQuestionIdx, 1);
      }

      history.push({
        questionIndex: qIndex,
        questionId: qId,
        previousAnswer: truncatePreview(prevAns),
        newAnswer: truncatePreview(newAns),
        timestamp: new Date().toISOString(),
        elapsedExamSeconds,
        timeSinceLastActionMs,
      });

      if (history.length > 250) {
        answerChangeHistoryRef.current = history.slice(-250);
      }
    },
    [questions, startTime]
  );

  const buildExamForensics = useCallback((): ExamForensics => {
    const now = Date.now();
    const currIdx = activeQuestionIndexRef.current;
    if (isWindowActiveRef.current && questionTimeMapRef.current[currIdx]) {
      const dwell = Math.max(0, (now - currentQuestionEnterTimeRef.current) / 1000);
      questionTimeMapRef.current[currIdx].totalDwellSeconds += dwell;
    }

    const questionTimeAnalytics: QuestionTimeAnalytics[] = questions.map((q, idx) => {
      const data = questionTimeMapRef.current[idx];
      return {
        questionIndex: idx,
        questionId: String(q.id || `q_${idx}`),
        totalDwellSeconds: Math.round(data?.totalDwellSeconds || 0),
        visitCount: data?.visitCount || (answers[idx] !== undefined ? 1 : 0),
        firstVisitElapsedSeconds: data?.firstVisitElapsedSeconds || 0,
        lastVisitElapsedSeconds: data?.lastVisitElapsedSeconds || 0,
      };
    });

    return {
      answerChangeLogs: [...answerChangeHistoryRef.current],
      questionTimeAnalytics,
      // Stable id-keyed mirror of the positional answers, so a re-grade survives
      // question reordering or deletion.
      answersByQuestionId: buildAnswersByQuestionId(questions, answers),
      exceededMaxViolations: isFinalSecurityLock || (maxViolations > 0 && violations.length >= maxViolations),
      proctorStudentId: sessionHash,
      totalPenaltySeconds,
      finalStrikeCount: strikeCount,
      finalTierReached: activeLockedTier?.name || (tierHistory.length > 0 ? tierHistory[tierHistory.length - 1]?.tierName : undefined),
      autoSubmittedBySecurity: isFinalSecurityLock,
      tierHistory: [...tierHistory],
      studentPin: studentPinInput || undefined,
    };
  }, [
    questions,
    answers,
    maxViolations,
    violations.length,
    sessionHash,
    isFinalSecurityLock,
    totalPenaltySeconds,
    strikeCount,
    activeLockedTier,
    tierHistory,
    studentPinInput,
  ]);

  // ─── 4. Submit & Grading Handler (Deterministic + AI Pipeline) ────────────
  const handleSubmitExam = useCallback(async () => {
    if (isSubmitted || isGrading || isSubmittingRef.current || isSubmittedRef.current) return;
    if (timerExpiryAutoSubmitTimerRef.current) {
      clearTimeout(timerExpiryAutoSubmitTimerRef.current);
      timerExpiryAutoSubmitTimerRef.current = null;
    }
    isSubmittingRef.current = true;
    setShowSubmitModal(false);
    setIsGrading(true);
    releaseKeyboardLock();

    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => { });
    }

    // Immediately notify live invigilator cockpit of submission
    const submitTelemetry: ProctorStudentState = {
      studentId: sessionHash,
      studentName: candidateName || 'Candidate',
      candidateNumber: candidateNumber || '',
      candidateClass: candidateClass || '',
      draftKey: heartbeatProofRef.current.draftKey,
      heartbeatKey: heartbeatProofRef.current.heartbeatKey,
      status: 'submitted',
      answeredCount: quizStats.answeredItems,
      totalQuestions: quizStats.totalItems,
      currentIndex: currentIndex + 1,
      timeLeftSeconds: 0,
      violationsCount: violations.length,
      strikeCount,
      currentTierName: activeLockedTier?.name,
      currentTierAction: activeLockedTier?.action,
      totalPenaltySeconds,
      autoSubmittedBySecurity: isFinalSecurityLock,
      lastViolation: violations[violations.length - 1]?.detail,
      lockReason: undefined,
      multiMonitorDetected: false,
      deviceOS: typeof navigator !== 'undefined' ? (navigator.userAgent.includes('Mobile') ? 'Mobile' : 'Desktop') : 'Web',
      lastHeartbeat: Date.now(),
      quizCode: resolvedQuizCode,
      quizTitle: title,
      submissionSyncStatus: 'syncing',
    };
    sendStudentHeartbeat(submitTelemetry);
    sendStudentViolation(resolvedQuizCode, submitTelemetry, {
      type: isFinalSecurityLock ? 'exceeded_limit' : 'submitted',
      detail: isFinalSecurityLock
        ? `🛑 Auto-submitted by Security Policy (${strikeCount} strikes recorded)`
        : (isExamMode && timeLeft <= 0)
          ? `⏱️ Time Expired. Exam auto-submitted (${quizStats.answeredItems}/${quizStats.totalItems} answered)`
          : `Exam submitted (${quizStats.answeredItems}/${quizStats.totalItems} answered)`,
      severity: isFinalSecurityLock ? 'critical' : 'info',
    });

    // ── Formal Exam Mode: Fast Deferred Submit Pipeline ──
    // Saves raw responses to Supabase immediately with zero AI rate-limit delays.
    if (isExamMode) {
      setGradingProgressText('Submitting examination responses to examiner...');
      const finalQuizCode = (resolvedQuizCode || testIdOrCode || 'EXAM').toUpperCase();
      const finalQuizId = effectiveDraftQuizId;
      try {
        const durationSec = Math.max(1, Math.round((Date.now() - startTime) / 1000));
        const totalMarks = questions.reduce((sum, q) => sum + (q.marks || 1), 0);
        let earnedMarks = 0;
        const qResults: QuestionSubmissionResult[] = [];
        const topicBreakdown: Record<string, { totalMarks: number; earnedMarks: number; percentage: number }> = {};

        for (let idx = 0; idx < questions.length; idx++) {
          const q = questions[idx];
          const top = q.topic || 'General';
          if (!topicBreakdown[top]) topicBreakdown[top] = { totalMarks: 0, earnedMarks: 0, percentage: 0 };
          const qMarks = q.marks || 1;
          topicBreakdown[top].totalMarks += qMarks;

          let isCorrect = false;
          let qEarned = 0;
          let aiFeedback: string | undefined;
          let gradingMethod: 'mcq' | 'deterministic' | 'ai_gemini' | 'rule_fallback' = 'deterministic';
          const subResults: any[] = [];

          const isMcq =
            q.question_style === 'Multiple Choice' ||
            q.question_style === 'Multiple Select' ||
            (q.options && q.options.length > 0 && q.question_style !== 'Structured');

          // Candidate payloads are sanitized in exam mode, so there is no answer
          // key to grade against here. Leave every part explicitly "awaiting" and
          // let the teacher-side grader (which has the full question) score it.
          const hasAnswerKey = Boolean(
            q.mark_scheme || (q.sub_questions || []).some((sq) => Boolean(sq.mark_scheme))
          );

          if (q.sub_questions && q.sub_questions.length > 0 && !isMcq) {
            let totalSubEarned = 0;
            const tableOwnerSubIdx = findTableCompletionSubIndex(q);
            const rawTableAns = answers[`${idx}_table`];
            const hasTableVal = Object.values(parseTableCellAnswers(rawTableAns)).some(Boolean);
            for (let sIdx = 0; sIdx < q.sub_questions.length; sIdx++) {
              const sq = q.sub_questions[sIdx];
              const subKey = `${idx}_${sIdx}`;
              let subAns = (answers[subKey] !== undefined ? answers[subKey] : (answers[idx] as any)?.[sIdx]) ?? '';
              if ((subAns === undefined || subAns === '') && sIdx === tableOwnerSubIdx && hasTableVal && rawTableAns !== undefined) {
                subAns = rawTableAns;
              }
              const subMarks = sq.marks || 1;

              if (!hasAnswerKey) {
                subResults.push({
                  subId: sq.sub_id,
                  questionText: sq.question_text,
                  studentAnswer: subAns,
                  earnedMarks: 0,
                  maxMarks: subMarks,
                  isCorrect: false,
                  feedback: 'Awaiting examiner AI evaluation',
                });
                continue;
              }

              const det = gradeDeterministicAnswer(subAns, q, sIdx);
              if (det.isHandled) {
                totalSubEarned += det.earnedMarks;
                subResults.push({
                  subId: sq.sub_id,
                  questionText: sq.question_text,
                  studentAnswer: subAns,
                  earnedMarks: det.earnedMarks,
                  maxMarks: subMarks,
                  isCorrect: det.isCorrect,
                  feedback: det.feedback,
                });
              } else {
                subResults.push({
                  subId: sq.sub_id,
                  questionText: sq.question_text,
                  studentAnswer: subAns,
                  earnedMarks: 0,
                  maxMarks: subMarks,
                  isCorrect: false,
                  feedback: 'Awaiting examiner AI evaluation',
                });
              }
            }
            qEarned = Math.min(totalSubEarned, qMarks);
            isCorrect = qEarned === qMarks;
          } else {
            const userAns = answers[idx] ?? '';
            if (!hasAnswerKey) {
              aiFeedback = 'Awaiting examiner AI evaluation';
              gradingMethod = 'deterministic';
            } else {
              const det = gradeDeterministicAnswer(userAns, q);
              if (det.isHandled) {
                qEarned = det.earnedMarks;
                isCorrect = det.isCorrect;
                aiFeedback = det.feedback;
                gradingMethod = det.matchType === 'mcq' ? 'mcq' : 'deterministic';
              } else {
                qEarned = 0;
                isCorrect = false;
                aiFeedback = 'Awaiting examiner AI evaluation';
                gradingMethod = 'deterministic';
              }
            }
          }

          earnedMarks += qEarned;
          topicBreakdown[top].earnedMarks += qEarned;

          qResults.push({
            questionId: q.id,
            questionNumber: idx + 1,
            questionText: q.question_text,
            options: q.options || undefined,
            topic: top,
            maxMarks: qMarks,
            earnedMarks: qEarned,
            isCorrect,
            studentAnswer: answers[idx] !== undefined ? answers[idx] : '',
            correctAnswer: resolveQuestionModelAnswer(q),
            misconceptions: (q as any).metadata?.misconceptions || (q as any).misconceptions || [],
            aiFeedback,
            gradingMethod,
            subQuestionResults: subResults.length > 0 ? subResults : undefined,
          });
        }

        Object.keys(topicBreakdown).forEach((top) => {
          const item = topicBreakdown[top];
          item.percentage = item.totalMarks > 0 ? (item.earnedMarks / item.totalMarks) * 100 : 0;
        });

        const issuedResultPin = createPostSubmitResultPin();
        const submission: StudentSubmission = {
          id: `sub_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
          quizId: finalQuizId,
          quizCode: finalQuizCode,
          quizTitle: title,
          subject: headerConfig?.subject || 'Chemistry',
          studentName: candidateName.trim() || 'Candidate',
          studentClass: candidateClass.trim() || 'General',
          candidateNumber: candidateNumber.trim() || undefined,
          submittedAt: new Date().toISOString(),
          durationSeconds: durationSec,
          score: earnedMarks,
          totalMarks,
          percentage: totalMarks > 0 ? Math.round((earnedMarks / totalMarks) * 100) : 100,
          violationsCount: violations.length,
          proctoringLogs: violations.map((v, i) => ({
            timestamp: v.timestamp,
            event: v.detail,
            strike: i + 1,
            severity: v.type === 'blocked_shortcut' || v.type === 'multi_monitor' ? 'critical' : 'warning',
            type: v.type,
            detail: v.detail,
            elapsedExamSeconds: v.elapsedExamSeconds,
          })),
          rawAnswers: { ...answers },
          questionResults: qResults,
          topicBreakdown,
          status: 'submitted',
          ...(issuedResultPin ? { resultPin: issuedResultPin } : {}),
          forensics: buildExamForensics(),
        };

        saveDeviceReceipt({
          quizCode: finalQuizCode,
          quizTitle: title,
          studentName: candidateName.trim() || 'Candidate',
          studentClass: candidateClass.trim() || undefined,
          candidateNumber: candidateNumber.trim() || undefined,
          submittedAt: submission.submittedAt,
          ...(issuedResultPin ? { resultPin: issuedResultPin } : {}),
        });

        setCompletedSubmission(submission);

        if (!timerExpiryAutoSubmitTriggeredRef.current) {
          const uploadJitterMs = Math.floor(Math.random() * 7000);
          if (uploadJitterMs > 100) {
            setGradingProgressText('Sealing and queueing examination script for upload...');
            await new Promise((r) => setTimeout(r, uploadJitterMs));
          }
        }

        const syncResult = await saveQuizSubmissionWithVerification(
          submission,
          3,
          (attempt, total) => setGradingProgressText(`Syncing responses with server... (Attempt ${attempt} of ${total})`)
        );

        if (syncResult.success) {
          setSyncStatus('synced');
          setSyncErrorMessage(null);
          try {
            localStorage.removeItem(sessionKey);
            sessionStorage.removeItem(sessionKey);
            clearExamDraft(
              finalQuizCode,
              finalQuizId,
              buildStudentDraftIdentifier(candidateName, studentPinInput, candidateClass),
              studentPinInput || undefined,
              { localOnly: true }
            ).catch(() => { });
          } catch { }
        } else {
          setSyncStatus('offline_failed');
          setSyncErrorMessage(
            syncResult.error || 'Server did not acknowledge upload. Encrypted .exam backup downloaded to device.'
          );
          exportSubmissionToFile(submission).catch(() => { });
        }

        sendStudentHeartbeat({
          ...submitTelemetry,
          submissionSyncStatus: syncResult.success ? 'synced' : 'offline_failed',
          lastHeartbeat: Date.now(),
        });

        isSubmittedRef.current = true;
        setIsSubmitted(true);
      } catch (err: any) {
        console.error('Failed to submit exam:', err);

        // Never leave the result screen without a submission object: if grading
        // or serialization throws, keep a local receipt of the raw responses so the
        // candidate can still see that the attempt was recorded.
        const fallbackTotalMarks = questions.reduce((sum, q) => sum + (q.marks || 1), 0);
        const fallback: StudentSubmission = {
          id: `sub_local_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
          quizId: finalQuizId,
          quizCode: finalQuizCode,
          quizTitle: title,
          subject: headerConfig?.subject || 'Chemistry',
          studentName: candidateName.trim() || 'Candidate',
          studentClass: candidateClass.trim() || 'General',
          candidateNumber: candidateNumber.trim() || undefined,
          submittedAt: new Date().toISOString(),
          durationSeconds: Math.max(1, Math.round((Date.now() - startTime) / 1000)),
          score: 0,
          totalMarks: fallbackTotalMarks,
          percentage: 0,
          violationsCount: violations.length,
          proctoringLogs: violations.map((v, i) => ({
            timestamp: v.timestamp,
            event: v.detail,
            strike: i + 1,
            severity: v.type === 'blocked_shortcut' || v.type === 'multi_monitor' ? 'critical' : 'warning',
            type: v.type,
            detail: v.detail,
            elapsedExamSeconds: v.elapsedExamSeconds,
          })),
          questionResults: [],
          topicBreakdown: {},
          rawAnswers: { ...answers },
          status: 'submitted',
          resultPin: createPostSubmitResultPin(),
          forensics: {
            answersByQuestionId: buildAnswersByQuestionId(questions, answers),
            proctorStudentId: sessionHash,
            studentPin: studentPinInput || undefined,
          },
        };
        saveQuizSubmission(fallback);
        saveToSubmissionOutbox(fallback, 'failed', err?.message || 'Submission interrupted locally');
        setCompletedSubmission(fallback);
        setSyncStatus('offline_failed');
        setSyncErrorMessage(err?.message || 'Network error occurred during submission. Encrypted .exam backup downloaded.');
        exportSubmissionToFile(fallback).catch(() => { });
        sendStudentHeartbeat({
          ...submitTelemetry,
          submissionSyncStatus: 'offline_failed',
          lastHeartbeat: Date.now(),
        });
        isSubmittedRef.current = true;
        setIsSubmitted(true);
      } finally {
        if (!isSubmittedRef.current) {
          isSubmittingRef.current = false;
        }
        setIsGrading(false);
      }
      return;
    }

    // ── Practice Mode: Immediate Client AI Pipeline ──
    setGradingProgressText('Evaluating answers with Deterministic Matcher & AI Examiner...');

    try {
      const durationSec = Math.max(1, Math.round((Date.now() - startTime) / 1000));
      const totalMarks = questions.reduce((sum, q) => sum + (q.marks || 1), 0);
      let earnedMarks = 0;
      const qResults: QuestionSubmissionResult[] = [];
      const topicBreakdown: Record<string, { totalMarks: number; earnedMarks: number; percentage: number }> = {};

      for (let idx = 0; idx < questions.length; idx++) {
        const q = questions[idx];
        const top = q.topic || 'General';
        if (!topicBreakdown[top]) topicBreakdown[top] = { totalMarks: 0, earnedMarks: 0, percentage: 0 };
        const qMarks = q.marks || 1;
        topicBreakdown[top].totalMarks += qMarks;

        let isCorrect = false;
        let qEarned = 0;
        let aiFeedback: string | undefined;
        let missingPoints: string[] | undefined;
        let criteriaBreakdown: Array<{ point: string; achieved: boolean; examinerNote?: string }> | undefined;
        let gradingMethod: 'mcq' | 'deterministic' | 'ai_gemini' | 'rule_fallback' = 'deterministic';
        const subResults: any[] = [];

        try {
          // Case A: Multi-Part Structured Question (excluding MCQ/Multiple Select)
          const isMcq = q.question_style === 'Multiple Choice' || q.question_style === 'Multiple Select' || (q.options && q.options.length > 0 && q.question_style !== 'Structured');
          if (q.sub_questions && q.sub_questions.length > 0 && !isMcq) {
            let totalSubEarned = 0;
            const tableOwnerSubIdx = findTableCompletionSubIndex(q);
            const rawTableAns = answers[`${idx}_table`];
            const hasTableVal = Object.values(parseTableCellAnswers(rawTableAns)).some(Boolean);
            for (let sIdx = 0; sIdx < q.sub_questions.length; sIdx++) {
              const sq = q.sub_questions[sIdx];
              const subKey = `${idx}_${sIdx}`;
              let subAns = (answers[subKey] !== undefined ? answers[subKey] : (answers[idx] as any)?.[sIdx]) ?? '';
              if ((subAns === undefined || subAns === '') && sIdx === tableOwnerSubIdx && hasTableVal && rawTableAns !== undefined) {
                subAns = rawTableAns;
              }
              const subMarks = sq.marks || 1;

              try {
                // Fast deterministic evaluation first
                const det = gradeDeterministicAnswer(subAns, q, sIdx);
                if (det.isHandled) {
                  totalSubEarned += det.earnedMarks;
                  subResults.push({
                    subId: sq.sub_id,
                    studentAnswer: subAns,
                    earnedMarks: det.earnedMarks,
                    maxMarks: subMarks,
                    isCorrect: det.isCorrect,
                    feedback: det.feedback,
                  });
                } else {
                  // Descriptive sub-part -> evaluate with Gemini AI Examiner
                  setGradingProgressText(`AI Examiner evaluating Q${idx + 1}(${sq.sub_id})...`);
                  const aiRes = await evaluateAnswerWithGemini(q, sIdx, String(subAns));
                  totalSubEarned += aiRes.earnedMarks;
                  gradingMethod = aiRes.evaluatedBy === 'gemini' ? 'ai_gemini' : 'rule_fallback';
                  subResults.push({
                    subId: sq.sub_id,
                    studentAnswer: subAns,
                    earnedMarks: aiRes.earnedMarks,
                    maxMarks: subMarks,
                    isCorrect: aiRes.isCorrect,
                    feedback: aiRes.feedback,
                    criteria: aiRes.criteriaResults,
                  });
                }
              } catch (subErr) {
                console.warn(`Sub-question evaluation fallback for Q${idx + 1}(${sq.sub_id}):`, subErr);
                subResults.push({
                  subId: sq.sub_id,
                  studentAnswer: subAns,
                  earnedMarks: 0,
                  maxMarks: subMarks,
                  isCorrect: false,
                  feedback: 'Saved for manual examiner review.',
                });
              }
            }

            qEarned = Math.min(totalSubEarned, qMarks);
            isCorrect = qEarned === qMarks;
          }
          // Case B: Standalone Question (MCQ, Multiple-Select, Matching Table, or Structured)
          else {
            const userAns = answers[idx] ?? '';
            const det = gradeDeterministicAnswer(userAns, q);
            if (det.isHandled) {
              qEarned = det.earnedMarks;
              isCorrect = det.isCorrect;
              aiFeedback = det.feedback;
              gradingMethod = det.matchType === 'mcq' ? 'mcq' : 'deterministic';
            } else {
              setGradingProgressText(`AI Examiner evaluating Question ${idx + 1}...`);
              const aiRes = await evaluateAnswerWithGemini(q, undefined, String(userAns));
              qEarned = aiRes.earnedMarks;
              isCorrect = aiRes.isCorrect;
              aiFeedback = aiRes.feedback;
              missingPoints = aiRes.missingKeyPoints;
              criteriaBreakdown = aiRes.criteriaResults;
              gradingMethod = aiRes.evaluatedBy === 'gemini' ? 'ai_gemini' : 'rule_fallback';
            }
          }
        } catch (qErr) {
          console.warn(`Question evaluation fallback for Question ${idx + 1}:`, qErr);
          qEarned = 0;
          isCorrect = false;
          aiFeedback = 'Automated evaluation fallback applied. Response saved for teacher review.';
          gradingMethod = 'rule_fallback';
        }

        earnedMarks += qEarned;
        topicBreakdown[top].earnedMarks += qEarned;

        qResults.push({
          questionId: q.id,
          questionNumber: idx + 1,
          questionText: q.question_text,
          options: q.options || undefined,
          topic: top,
          maxMarks: qMarks,
          earnedMarks: qEarned,
          isCorrect,
          studentAnswer: answers[idx] !== undefined ? answers[idx] : '',
          correctAnswer: resolveQuestionModelAnswer(q),
          misconceptions: (q as any).metadata?.misconceptions || (q as any).misconceptions || [],
          aiFeedback,
          missingPoints,
          criteriaBreakdown,
          gradingMethod,
          subQuestionResults: subResults.length > 0 ? subResults : undefined,
        });
      }

      Object.keys(topicBreakdown).forEach((top) => {
        const item = topicBreakdown[top];
        item.percentage = item.totalMarks > 0 ? (item.earnedMarks / item.totalMarks) * 100 : 0;
      });

      const finalQuizCode = (resolvedQuizCode || testIdOrCode || 'EXAM').toUpperCase();
      const finalQuizId = effectiveDraftQuizId;

      const submission: StudentSubmission = {
        id: `sub_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
        quizId: finalQuizId,
        quizCode: finalQuizCode,
        quizTitle: title,
        subject: headerConfig?.subject || 'Chemistry',
        studentName: candidateName.trim() || 'Candidate',
        studentClass: candidateClass.trim() || 'General',
        candidateNumber: candidateNumber.trim() || undefined,
        submittedAt: new Date().toISOString(),
        durationSeconds: durationSec,
        score: earnedMarks,
        totalMarks,
        percentage: totalMarks > 0 ? Math.round((earnedMarks / totalMarks) * 100) : 100,
        violationsCount: violations.length,
        proctoringLogs: violations.map((v, i) => ({
          timestamp: v.timestamp,
          event: v.detail,
          strike: i + 1,
          severity: v.type === 'blocked_shortcut' || v.type === 'multi_monitor' ? 'critical' : 'warning',
          type: v.type,
          detail: v.detail,
          elapsedExamSeconds: v.elapsedExamSeconds,
        })),
        rawAnswers: answers,
        questionResults: qResults,
        topicBreakdown,
        status: 'graded',
        resultPin: createPostSubmitResultPin(),
        forensics: buildExamForensics(),
      };

      setCompletedSubmission(submission);

      const syncResult = await saveQuizSubmissionWithVerification(
        submission,
        3,
        (attempt, total) => setGradingProgressText(`Syncing responses with server... (Attempt ${attempt} of ${total})`)
      );

      if (syncResult.success) {
        setSyncStatus('synced');
        setSyncErrorMessage(null);
        try {
          localStorage.removeItem(sessionKey);
          sessionStorage.removeItem(sessionKey);
          clearExamDraft(
            finalQuizCode,
            finalQuizId,
            buildStudentDraftIdentifier(candidateName, studentPinInput, candidateClass),
            studentPinInput || undefined,
            { localOnly: true }
          ).catch(() => { });
        } catch { }
      } else {
        setSyncStatus('offline_failed');
        setSyncErrorMessage(
          syncResult.error || 'Server did not acknowledge upload. Encrypted .exam backup downloaded to device.'
        );
        exportSubmissionToFile(submission).catch(() => { });
      }

      sendStudentHeartbeat({
        ...submitTelemetry,
        submissionSyncStatus: syncResult.success ? 'synced' : 'offline_failed',
        lastHeartbeat: Date.now(),
      });

      isSubmittedRef.current = true;
      setIsSubmitted(true);
    } catch (err: any) {
      console.error('Failed to grade student submission:', err);
      setSyncStatus('offline_failed');
      setSyncErrorMessage(err?.message || 'Grading evaluation error');
      sendStudentHeartbeat({
        ...submitTelemetry,
        submissionSyncStatus: 'offline_failed',
        lastHeartbeat: Date.now(),
      });
      isSubmittedRef.current = true;
      setIsSubmitted(true);
    } finally {
      if (!isSubmittedRef.current) {
        isSubmittingRef.current = false;
      }
      setIsGrading(false);
    }
  }, [
    isSubmitted,
    isGrading,
    isExamMode,
    startTime,
    questions,
    answers,
    testIdOrCode,
    resolvedQuizCode,
    resolvedTestId,
    resolvedPublishedId,
    title,
    headerConfig,
    candidateName,
    candidateClass,
    candidateNumber,
    violations,
    sessionKey,
    studentPinInput,
    quizStats,
    currentIndex,
    timeLeft,
    sessionHash,
    buildExamForensics,
    effectiveDraftQuizId,
  ]);
  submitExamRef.current = handleSubmitExam;

  const handleRetryCloudSync = useCallback(async () => {
    if (!completedSubmission || isRetryingSync) return;
    setIsRetryingSync(true);
    try {
      const syncResult = await saveQuizSubmissionWithVerification(completedSubmission, 3);
      if (syncResult.success) {
        setSyncStatus('synced');
        setSyncErrorMessage(null);
        try {
          localStorage.removeItem(sessionKey);
          sessionStorage.removeItem(sessionKey);
          clearExamDraft(
            completedSubmission.quizCode,
            completedSubmission.quizId,
            buildStudentDraftIdentifier(candidateName, studentPinInput, candidateClass),
            studentPinInput || undefined,
            { localOnly: true }
          ).catch(() => { });
        } catch { }
      } else {
        setSyncErrorMessage(syncResult.error || 'Retry attempt failed. Please check internet connection.');
      }
    } catch (err: any) {
      setSyncErrorMessage(err?.message || 'Sync error');
    } finally {
      setIsRetryingSync(false);
    }
  }, [completedSubmission, isRetryingSync, sessionKey, resolvedQuizCode, studentPinInput, candidateName, candidateClass]);

  /**
   * Guarded Mid-Exam Emergency Save & Exit:
   * Immediately compiles all current answers, grades deterministic items, seals the payload
   * into an AES-256-GCM encrypted `.exam` file, triggers browser download, and queues in outbox.
   */
  const handleEmergencySaveAndExit = useCallback(async () => {
    if (isSubmitted || isGrading || isSubmittingRef.current || isSubmittedRef.current) return;
    if (timerExpiryAutoSubmitTimerRef.current) {
      clearTimeout(timerExpiryAutoSubmitTimerRef.current);
      timerExpiryAutoSubmitTimerRef.current = null;
    }
    isSubmittingRef.current = true;
    isSubmittedRef.current = true;
    setIsLockedByProctor(false);
    setIsFullscreenGraceActive(false);
    setShowEmergencyExitModal(false);
    releaseKeyboardLock();

    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => { });
    }

    try {
      const durationSec = Math.max(1, Math.round((Date.now() - startTime) / 1000));
      let totalMarks = 0;
      let earnedMarks = 0;
      const qResults: QuestionSubmissionResult[] = [];
      const topicBreakdown: Record<string, { totalMarks: number; earnedMarks: number; percentage: number }> = {};

      for (let idx = 0; idx < questions.length; idx++) {
        const q = questions[idx];
        const qMarks = q.marks || 1;
        totalMarks += qMarks;
        const top = q.topic || 'General';
        if (!topicBreakdown[top]) {
          topicBreakdown[top] = { totalMarks: 0, earnedMarks: 0, percentage: 0 };
        }
        topicBreakdown[top].totalMarks += qMarks;

        let qEarned = 0;
        let isCorrect = false;
        let aiFeedback = 'Emergency offline package — awaiting examiner review';
        let gradingMethod: 'mcq' | 'deterministic' | 'ai' = 'deterministic';

        const subs = q.sub_questions || [];
        const hasSubQuestions = subs.length > 0;
        const subResults: NonNullable<QuestionSubmissionResult['subQuestionResults']> = [];

        if (hasSubQuestions) {
          for (let sIdx = 0; sIdx < subs.length; sIdx++) {
            const sub = subs[sIdx];
            const subMax = sub.marks || 1;
            const studentVal = answers[`${idx}_${sIdx}`] !== undefined ? answers[`${idx}_${sIdx}`] : '';
            const det = gradeDeterministicAnswer(studentVal, q, sIdx);
            const sEarned = det.isHandled ? det.earnedMarks : 0;
            qEarned += sEarned;
            subResults.push({
              subId: sub.sub_id || `(${String.fromCharCode(97 + sIdx)})`,
              questionText: sub.question_text,
              studentAnswer: studentVal,
              earnedMarks: sEarned,
              maxMarks: subMax,
              isCorrect: det.isHandled ? det.isCorrect : false,
              feedback: det.isHandled ? det.feedback : 'Awaiting examiner evaluation',
            });
          }
          qEarned = Math.min(qEarned, qMarks);
          isCorrect = qEarned >= qMarks;
        } else {
          const studentVal = answers[idx] !== undefined ? answers[idx] : '';
          const det = gradeDeterministicAnswer(studentVal, q);
          if (det.isHandled) {
            qEarned = det.earnedMarks;
            isCorrect = det.isCorrect;
            aiFeedback = det.feedback;
            gradingMethod = det.matchType === 'mcq' ? 'mcq' : 'deterministic';
          }
        }

        earnedMarks += qEarned;
        topicBreakdown[top].earnedMarks += qEarned;

        qResults.push({
          questionId: q.id,
          questionNumber: idx + 1,
          questionText: q.question_text,
          options: q.options || undefined,
          topic: top,
          maxMarks: qMarks,
          earnedMarks: qEarned,
          isCorrect,
          studentAnswer: answers[idx] !== undefined ? answers[idx] : '',
          correctAnswer: resolveQuestionModelAnswer(q),
          misconceptions: (q as any).metadata?.misconceptions || (q as any).misconceptions || [],
          aiFeedback,
          gradingMethod,
          subQuestionResults: subResults.length > 0 ? subResults : undefined,
        });
      }

      Object.keys(topicBreakdown).forEach((top) => {
        const item = topicBreakdown[top];
        item.percentage = item.totalMarks > 0 ? (item.earnedMarks / item.totalMarks) * 100 : 0;
      });

      const finalQuizCode = resolvedQuizCode || (testIdOrCode || 'EXAM').toUpperCase();
      const finalQuizId = effectiveDraftQuizId;
      const baseForensics = buildExamForensics();
      const emergencyResultPin = createPostSubmitResultPin();

      const emergencySubmission: StudentSubmission = {
        id: `sub_emerg_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
        quizId: finalQuizId,
        quizCode: finalQuizCode,
        quizTitle: title,
        subject: headerConfig?.subject || 'Chemistry',
        studentName: candidateName.trim() || 'Candidate',
        studentClass: candidateClass.trim() || 'General',
        candidateNumber: candidateNumber.trim() || undefined,
        submittedAt: new Date().toISOString(),
        durationSeconds: durationSec,
        score: earnedMarks,
        totalMarks,
        percentage: totalMarks > 0 ? Math.round((earnedMarks / totalMarks) * 100) : 100,
        violationsCount: violations.length,
        proctoringLogs: violations.map((v, i) => ({
          timestamp: v.timestamp,
          event: v.detail,
          strike: i + 1,
          severity: v.type === 'blocked_shortcut' || v.type === 'multi_monitor' ? 'critical' : 'warning',
          type: v.type,
          detail: v.detail,
          elapsedExamSeconds: v.elapsedExamSeconds,
        })),
        rawAnswers: { ...answers },
        questionResults: qResults,
        topicBreakdown,
        status: 'submitted',
        ...(emergencyResultPin ? { resultPin: emergencyResultPin } : {}),
        forensics: {
          ...baseForensics,
          emergencyExitReason,
        },
      };

      saveQuizSubmission(emergencySubmission);
      saveToSubmissionOutbox(
        emergencySubmission,
        'pending',
        `Emergency Save & Exit (${emergencyExitReason})`
      );
      saveDeviceReceipt({
        quizCode: finalQuizCode,
        quizTitle: title,
        studentName: candidateName.trim() || 'Candidate',
        studentClass: candidateClass.trim() || undefined,
        candidateNumber: candidateNumber.trim() || undefined,
        submittedAt: emergencySubmission.submittedAt,
        ...(emergencyResultPin ? { resultPin: emergencyResultPin } : {}),
      });

      setCompletedSubmission(emergencySubmission);
      setSyncStatus('offline_failed');
      setSyncErrorMessage(
        `Emergency Save & Exit completed (${emergencyExitReason}). Your encrypted .exam file has been downloaded.`
      );
      setIsSubmitted(true);

      await exportSubmissionToFile(emergencySubmission);
    } finally {
      if (!isSubmittedRef.current) {
        isSubmittingRef.current = false;
      }
    }
  }, [
    isSubmitted,
    isGrading,
    startTime,
    questions,
    answers,
    resolvedQuizCode,
    testIdOrCode,
    effectiveDraftQuizId,
    buildExamForensics,
    title,
    headerConfig,
    candidateName,
    candidateClass,
    candidateNumber,
    violations,
    emergencyExitReason,
  ]);

  const handleOpenTeacherActionModal = useCallback((type: 'resubmit' | 'unlock') => {
    setTeacherActionType(type);
    setTeacherActionPin('');
    setTeacherActionError(null);
    setTeacherActionSuccess(null);
    setTeacherActionProgressText('');
    setShowTeacherActionModal(true);
  }, []);

  const handleTeacherAuthorizeAction = useCallback(async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (isTeacherActionRunning) return;

    const entered = teacherActionPin.trim();

    if (!entered) {
      setTeacherActionError('Please enter the Teacher / Proctor PIN.');
      return;
    }

    setIsTeacherActionRunning(true);
    const pinCheck = await verifyTeacherUnlockPinDetailed(
      completedSubmission?.quizCode || resolvedQuizCode,
      entered,
      teacherPinHash
    );
    if (!pinCheck.valid) {
      setIsTeacherActionRunning(false);
      setTeacherActionError(
        pinCheck.unreachable
          ? '⚠️ Cannot reach examiner server to verify Teacher PIN right now. Check Wi-Fi or use the Emergency Manual Backups below.'
          : '❌ Incorrect Teacher PIN. Please check with the exam invigilator.'
      );
      return;
    }

    // Wipe PIN state immediately upon verification so no value remains in the DOM
    setTeacherActionPin('');
    setTeacherActionError(null);

    if (teacherActionType === 'resubmit') {
      if (!completedSubmission) {
        setIsTeacherActionRunning(false);
        setTeacherActionError('No completed submission found to re-upload.');
        return;
      }
      setIsTeacherActionRunning(true);
      setTeacherActionProgressText('Initiating verified examiner re-upload...');
      try {
        const syncResult = await saveQuizSubmissionWithVerification(
          completedSubmission,
          5,
          (attempt, total) => setTeacherActionProgressText(`Connecting to server... (Attempt ${attempt} of ${total})`)
        );

        if (syncResult.success) {
          setSyncStatus('synced');
          setSyncErrorMessage(null);
          try {
            localStorage.removeItem(sessionKey);
            sessionStorage.removeItem(sessionKey);
            clearExamDraft(
              completedSubmission.quizCode,
              completedSubmission.quizId,
              buildStudentDraftIdentifier(candidateName, studentPinInput, candidateClass),
              studentPinInput || undefined,
              { localOnly: true }
            ).catch(() => { });
          } catch { }
          setTeacherActionSuccess(`✅ Delivery confirmed by examiner database at ${new Date().toLocaleTimeString()}!`);
        } else {
          setSyncStatus('offline_failed');
          setSyncErrorMessage(syncResult.error || 'Server did not acknowledge re-upload.');
          setTeacherActionError(syncResult.error || 'Server did not acknowledge upload after 5 attempts.');
        }
      } catch (err: any) {
        setTeacherActionError(err?.message || 'Re-upload failed due to network error.');
      } finally {
        setIsTeacherActionRunning(false);
      }
    } else if (teacherActionType === 'unlock') {
      // Teacher authorizes unlocking the exam session to resume answering
      setIsTeacherActionRunning(true);
      try {
        isSubmittingRef.current = false;
        timerExpiryAutoSubmitTriggeredRef.current = false;
        if (timerExpiryAutoSubmitTimerRef.current) {
          clearTimeout(timerExpiryAutoSubmitTimerRef.current);
          timerExpiryAutoSubmitTimerRef.current = null;
        }
        setIsSubmitted(false);
        setCompletedSubmission(null);
        setSyncStatus('idle');
        setSyncErrorMessage(null);
        if (isExamMode && timeLeft <= 60) {
          const graceSec = Math.max(timeLeft, 600);
          setTimeLeft(graceSec);
          setTargetEndTime(Date.now() + graceSec * 1000);
        }
        setShowTeacherActionModal(false);
        setSecurityAlert('🔓 Exam unlocked by invigilator. Resuming examination session.');
        setTimeout(() => setSecurityAlert(null), 5000);

        // Resume fullscreen & lock Escape/F11 if in exam mode
        await requestSecureFullscreen();
      } catch (err: any) {
        setTeacherActionError(err?.message || 'Failed to resume exam session.');
      } finally {
        setIsTeacherActionRunning(false);
      }
    }
  }, [
    teacherActionPin,
    teacherPinHash,
    resolvedQuizCode,
    teacherActionType,
    completedSubmission,
    sessionKey,
    studentPinInput,
    candidateName,
    candidateClass,
    isTeacherActionRunning,
    isExamMode,
    timeLeft,
  ]);

  // Reactive auto-retry when student machine reconnects to internet
  useEffect(() => {
    if (!isSubmitted || syncStatus !== 'offline_failed') return;
    const handleOnline = () => {
      console.log('Network connectivity restored; triggering automatic submission retry...');
      handleRetryCloudSync();
    };
    window.addEventListener('online', handleOnline);
    return () => {
      window.removeEventListener('online', handleOnline);
    };
  }, [isSubmitted, syncStatus, handleRetryCloudSync]);

  persistSessionRef.current = () => {
    const payload = sessionPayloadRef.current;
    if (!payload) return;
    if (!hasStarted || (isSubmitted && syncStatus !== 'offline_failed')) return;

    const serialized = JSON.stringify(payload);
    try {
      localStorage.setItem(sessionKey, serialized);
    } catch (e) {
      console.warn('LocalStorage save error:', e);
    }

    try {
      sessionStorage.setItem(sessionKey, serialized);
    } catch { }
  };

  // Auto-persist exam state to localStorage (and sessionStorage fallback) across tab & browser reloads.
  // The write is debounced by 400 ms; a pagehide/visibility flush covers abrupt exits.
  useEffect(() => {
    const shouldPersist = hasStarted && (!isSubmitted || syncStatus === 'offline_failed');
    if (!shouldPersist) return;

    sessionPayloadRef.current = {
      candidateName,
      candidateClass,
      candidateNumber,
      studentPin: studentPinInput,
      startTime,
      targetEndTime,
      currentIndex,
      answers,
      flaggedIndices: Array.from(flaggedIndices),
      audioProgress,
      isExamMode,
      showInstantSolutions,
      allowStudentScriptDownload,
      hasStarted,
      isSubmitted,
      completedSubmission: syncStatus === 'offline_failed' ? completedSubmission : null,
      syncStatus,
      syncErrorMessage,
      timeLeft,
      securityEnabled,
      enableWatermark,
      enableMultiMonitorDetection,
      hideEmergencyExamButton,
      requireTeacherUnlock,
      teacherPinHash,
      requireStudentPin,
      limitOneAttempt,
      isLockedByProctor,
      lockReason,
      lockTime,
      violations,
      fullscreenExitCount: fullscreenExitCountRef.current,
      securityTiersSnapshot: securityTiers,
      strikeCount,
      lastStrikeAt: lastStrikeAtRef.current,
      totalPenaltySeconds,
      tierHistory,
      autoSubmittedBySecurity: isFinalSecurityLock,
    };

    if (sessionPersistTimerRef.current) clearTimeout(sessionPersistTimerRef.current);
    sessionPersistTimerRef.current = setTimeout(() => {
      persistSessionRef.current();
    }, 400);

    return () => {
      if (sessionPersistTimerRef.current) clearTimeout(sessionPersistTimerRef.current);
    };
  }, [
    sessionKey,
    candidateName,
    candidateClass,
    candidateNumber,
    studentPinInput,
    startTime,
    targetEndTime,
    currentIndex,
    answers,
    flaggedIndices,
    audioProgress,
    isExamMode,
    showInstantSolutions,
    allowStudentScriptDownload,
    hasStarted,
    isSubmitted,
    completedSubmission,
    syncStatus,
    syncErrorMessage,
    timeLeft,
    securityEnabled,
    enableWatermark,
    enableMultiMonitorDetection,
    hideEmergencyExamButton,
    requireTeacherUnlock,
    teacherPinHash,
    requireStudentPin,
    limitOneAttempt,
    isLockedByProctor,
    lockReason,
    lockTime,
    violations,
    securityTiers,
    strikeCount,
    totalPenaltySeconds,
    tierHistory,
    isFinalSecurityLock,
  ]);

  // Immediate flush when the tab is backgrounded, browser closes, or laptop suspends/shuts down.
  useEffect(() => {
    const flushOnExit = () => {
      persistSessionRef.current();
      flushCloudDraftRef.current(true);
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') flushOnExit();
    };
    window.addEventListener('pagehide', flushOnExit);
    window.addEventListener('beforeunload', flushOnExit);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      window.removeEventListener('pagehide', flushOnExit);
      window.removeEventListener('beforeunload', flushOnExit);
      document.removeEventListener('visibilitychange', handleVisibility);
      if (sessionPersistTimerRef.current) clearTimeout(sessionPersistTimerRef.current);
      if (cloudDraftDebounceRef.current) clearTimeout(cloudDraftDebounceRef.current);
      if (timerExpiryAutoSubmitTimerRef.current) clearTimeout(timerExpiryAutoSubmitTimerRef.current);
    };
  }, []);

  // Keep latest cloud draft snapshot fresh on every edit without tearing down periodic timers.
  useEffect(() => {
    if (!hasStarted || isSubmitted || isGrading) {
      latestCloudDraftRef.current = null;
      return;
    }
    const identifier = buildStudentDraftIdentifier(candidateName, studentPinInput, candidateClass);
    if (!identifier || !resolvedQuizCode) {
      latestCloudDraftRef.current = null;
      return;
    }

    latestCloudDraftRef.current = {
      quizCode: resolvedQuizCode,
      quizId: effectiveDraftQuizId,
      studentName: candidateName,
      candidateNumber,
      candidateClass,
      studentPin: studentPinInput || undefined,
      answers,
      currentIndex,
      timeLeftSeconds: timeLeft,
      startTime,
      targetEndTime,
      flaggedIndices: Array.from(flaggedIndices),
      audioProgress,
      violations,
      isLockedByProctor,
      lockReason,
      lockTime,
      lastSavedAt: new Date().toISOString(),
      status: 'in_progress',
      securityTiersSnapshot: securityTiers,
      strikeCount,
      lastStrikeAt: lastStrikeAtRef.current,
      totalPenaltySeconds,
      tierHistory,
      autoSubmittedBySecurity: isFinalSecurityLock,
    };

    flushCloudDraftRef.current = (keepalive = false) => {
      if (cloudDraftDebounceRef.current) {
        clearTimeout(cloudDraftDebounceRef.current);
        cloudDraftDebounceRef.current = null;
      }
      const snapshot = latestCloudDraftRef.current;
      if (!snapshot) return;

      const fingerprint = computeCloudDraftFingerprint({
        answers: snapshot.answers,
        flaggedIndices: snapshot.flaggedIndices,
        audioProgress: snapshot.audioProgress,
        violationsCount: snapshot.violations?.length || 0,
        strikeCount: snapshot.strikeCount,
        isLockedByProctor: snapshot.isLockedByProctor,
        totalPenaltySeconds: snapshot.totalPenaltySeconds,
      });
      const now = Date.now();
      if (!keepalive && fingerprint === lastSyncedCloudFingerprintRef.current && now - lastSyncedCloudAtRef.current < 180000) {
        return;
      }
      if (keepalive && fingerprint === lastSyncedCloudFingerprintRef.current && now - lastSyncedCloudAtRef.current < 15000) {
        return;
      }
      if (keepalive) {
        lastSyncedCloudFingerprintRef.current = fingerprint;
        lastSyncedCloudAtRef.current = now;
      }

      saveExamDraft(snapshot, keepalive ? { keepalive: true } : undefined)
        .then((ok) => {
          if (ok) {
            lastSyncedCloudFingerprintRef.current = fingerprint;
            lastSyncedCloudAtRef.current = Date.now();
          }
        })
        .catch(() => { });
    };
  }, [
    hasStarted,
    isSubmitted,
    isGrading,
    resolvedQuizCode,
    effectiveDraftQuizId,
    candidateName,
    candidateNumber,
    candidateClass,
    studentPinInput,
    answers,
    currentIndex,
    timeLeft,
    startTime,
    targetEndTime,
    flaggedIndices,
    audioProgress,
    violations,
    isLockedByProctor,
    lockReason,
    lockTime,
    securityTiers,
    strikeCount,
    totalPenaltySeconds,
    tierHistory,
    isFinalSecurityLock,
  ]);

  // Debounced cloud draft sync (12s after durable answer/flag/violation edits; navigation stays local-only)
  useEffect(() => {
    if (!hasStarted || isSubmitted || isGrading) return;
    if (!latestCloudDraftRef.current) return;

    if (cloudDraftDebounceRef.current) clearTimeout(cloudDraftDebounceRef.current);
    const draftJitterMs = 12000 + Math.floor(Math.random() * 6000);
    cloudDraftDebounceRef.current = setTimeout(() => {
      flushCloudDraftRef.current(false);
    }, draftJitterMs);

    return () => {
      if (cloudDraftDebounceRef.current) clearTimeout(cloudDraftDebounceRef.current);
    };
  }, [
    hasStarted,
    isSubmitted,
    isGrading,
    answers,
    flaggedIndices,
    audioProgress,
    violations,
    isLockedByProctor,
    strikeCount,
    totalPenaltySeconds,
    isFinalSecurityLock,
  ]);

  // Jittered periodic cloud safety heartbeat (~90-110s, dirty-checked so idle tabs skip Postgres writes)
  useEffect(() => {
    if (!hasStarted || isSubmitted || isGrading) return;
    const identifier = buildStudentDraftIdentifier(candidateName, studentPinInput, candidateClass);
    if (!identifier || !resolvedQuizCode) return;

    const intervalMs = 90000 + Math.floor(Math.random() * 20000);
    const interval = setInterval(() => {
      flushCloudDraftRef.current(false);
    }, intervalMs);
    return () => clearInterval(interval);
  }, [hasStarted, isSubmitted, isGrading, resolvedQuizCode, effectiveDraftQuizId, candidateName, studentPinInput, candidateClass]);

  // ─── 5. Absolute Epoch Countdown Timer & Device Sleep / Tab Sync ─────────
  useEffect(() => {
    if (!hasStarted || isSubmitted || !isExamMode || !targetEndTime) return;

    const syncRemainingTime = () => {
      const now = Date.now();
      const remainingSec = Math.max(0, Math.round((targetEndTime - now) / 1000));
      setTimeLeft(remainingSec);

      if (remainingSec <= 0) {
        if (!isLockedByProctorRef.current || isFinalSecurityLockRef.current) {
          if (!timerExpiryAutoSubmitTriggeredRef.current) {
            timerExpiryAutoSubmitTriggeredRef.current = true;
            setTimeWarning('⏱️ Time Expired! Finalizing and uploading your examination responses...');
            const jitterMs = Math.floor(Math.random() * 15000);
            timerExpiryAutoSubmitTimerRef.current = setTimeout(() => {
              timerExpiryAutoSubmitTimerRef.current = null;
              if (submitExamRef.current) {
                submitExamRef.current();
              } else {
                handleSubmitExam();
              }
            }, jitterMs);
          }
        }
      } else {
        // Resilient latches ensure warnings fire even if browser throttles setInterval across 300s / 60s
        if (remainingSec <= 300 && remainingSec > 60 && examDurationSec > 330 && !hasShown5MinWarningRef.current) {
          hasShown5MinWarningRef.current = true;
          setTimeWarning('⚠️ 5 Minutes Remaining! Please review and finalize your answers.');
          setTimeout(() => setTimeWarning(null), 6000);
        } else if (remainingSec <= 60 && remainingSec > 0 && !hasShown1MinWarningRef.current) {
          hasShown1MinWarningRef.current = true;
          setTimeWarning('🚨 1 Minute Remaining! Examination will auto-submit when the countdown reaches zero.');
          setTimeout(() => setTimeWarning(null), 6000);
        }
      }
    };

    syncRemainingTime();
    const timer = setInterval(syncRemainingTime, 1000);

    const handleVisibilityOrFocus = () => {
      if (document.visibilityState === 'visible') {
        syncRemainingTime();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityOrFocus);
    window.addEventListener('focus', handleVisibilityOrFocus);

    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
      window.removeEventListener('focus', handleVisibilityOrFocus);
    };
  }, [hasStarted, isSubmitted, isExamMode, targetEndTime]);

  // ─── 5b. Prevent Accidental Tab Closure & Back Navigation ───────────────
  useEffect(() => {
    if (!hasStarted || isSubmitted) return;

    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      if (isSubmittingRef.current || isGrading) return;
      e.preventDefault();
      e.returnValue = 'An assessment is currently in progress. Your answers remain saved locally, but your timer continues running.';
      return e.returnValue;
    };

    window.addEventListener('beforeunload', handleBeforeUnload);

    try {
      window.history.pushState(null, '', window.location.href);
      const handlePopState = () => {
        window.history.pushState(null, '', window.location.href);
        setTimeWarning('⚠️ Back navigation is blocked during an active assessment. Use the Question Navigator to switch questions.');
        setTimeout(() => setTimeWarning(null), 5000);
      };
      window.addEventListener('popstate', handlePopState);
      return () => {
        window.removeEventListener('beforeunload', handleBeforeUnload);
        window.removeEventListener('popstate', handlePopState);
      };
    } catch {
      return () => {
        window.removeEventListener('beforeunload', handleBeforeUnload);
      };
    }
  }, [hasStarted, isSubmitted, isGrading]);

  // Detect existing in-progress draft when candidate enters their info
  useEffect(() => {
    if (
      hasStarted ||
      isSubmitted ||
      candidateName.trim().length < 2 ||
      (candidateClass.trim().length === 0 && selectableExamClasses.length > 0) ||
      !resolvedQuizCode
    ) {
      return;
    }

    // If student PIN is enforced, require the 4-digit PIN before detecting and revealing candidate drafts
    if (requireStudentPin && (!studentPinInput.trim() || studentPinInput.trim().length !== 4)) {
      setDetectedDraft(null);
      return;
    }

    const timer = setTimeout(() => {
      const finalId = resolvedPublishedId || resolvedTestId || testIdOrCode || 'direct_quiz';
      const draftIdent = buildStudentDraftIdentifier(candidateName, studentPinInput, candidateClass);
      const draft = findLocalExamDraft(resolvedQuizCode, finalId, draftIdent, {
        expectedStudentName: candidateName,
        expectedStudentClass: candidateClass,
        alternateQuizId: resolvedTestId && resolvedTestId !== finalId ? resolvedTestId : undefined,
      });
      if (draft && draft.status === 'in_progress' && Object.keys(draft.answers || {}).length > 0) {
        setDetectedDraft(draft);
      } else {
        setDetectedDraft(null);
      }
    }, 250);

    return () => clearTimeout(timer);
  }, [candidateName, candidateClass, selectableExamClasses.length, studentPinInput, resolvedQuizCode, resolvedPublishedId, resolvedTestId, testIdOrCode, hasStarted, isSubmitted, requireStudentPin]);

  // ─── 6. Start Exam & Enter Fullscreen ──────────────────────────────────────
  const applyRecoveredDraftState = async (draft: ExamDraftPayload) => {
    setAnswers(draft.answers || {});
    setCurrentIndex(draft.currentIndex || 0);
    if (draft.candidateClass) setCandidateClass(draft.candidateClass);
    if (draft.candidateNumber) setCandidateNumber(draft.candidateNumber);
    if (draft.flaggedIndices) setFlaggedIndices(new Set(draft.flaggedIndices));
    if (draft.audioProgress) setAudioProgress(draft.audioProgress);
    if (draft.violations) setViolations(draft.violations);
    if (draft.securityTiersSnapshot && draft.securityTiersSnapshot.length > 0) {
      setSecurityTiers(normalizeSecurityTiers(draft.securityTiersSnapshot));
    }
    if (draft.strikeCount !== undefined) {
      setStrikeCount(draft.strikeCount);
    }
    if (draft.lastStrikeAt !== undefined) {
      lastStrikeAtRef.current = draft.lastStrikeAt;
    }
    if (draft.totalPenaltySeconds !== undefined) {
      setTotalPenaltySeconds(draft.totalPenaltySeconds);
    }
    if (draft.tierHistory) {
      setTierHistory(draft.tierHistory);
    }
    if (draft.autoSubmittedBySecurity) {
      setIsFinalSecurityLock(true);
    }
    if (draft.isLockedByProctor) {
      setIsLockedByProctor(draft.isLockedByProctor);
      setLockReason(draft.lockReason || '');
      setLockTime(draft.lockTime || '');
    }

    const now = Date.now();
    const resumeClock = resolveResumeClock(draft, now, examDurationSec);
    setStartTime(draft.startTime || now);
    setTargetEndTime(resumeClock.deadline);
    setTimeLeft(resumeClock.remainingSeconds);

    if (resumeClock.expired) {
      setSecurityAlert(
        '⏱️ Examination time expired while this session was closed. Submitting your saved answers now.'
      );
    } else if (resumeClock.derivedFromStart) {
      setSecurityAlert(
        `🔄 Session resumed. Time is calculated from the original start (${Math.ceil(
          resumeClock.remainingSeconds / 60
        )} minutes remaining).`
      );
    }

    if (securityEnabled && containerRef.current && !document.fullscreenElement) {
      await requestSecureFullscreen();
    }

    lastSyncedCloudFingerprintRef.current = '';
    lastSyncedCloudAtRef.current = 0;
    timerExpiryAutoSubmitTriggeredRef.current = false;
    setHasStarted(true);
    setDetectedDraft(null);
  };

  const verifyEntryWithLegacyFallback = async (
    exitFullscreenIfEntered: () => void,
    isResume: boolean
  ): Promise<boolean> => {
    if (requireStudentPin) {
      const pin = studentPinInput.trim();
      setIsCheckingAttempt(true);
      try {
        const result = await verifyStudentPin(candidateName, candidateClass, pin);
        if (!result.valid) {
          setIsCheckingAttempt(false);
          exitFullscreenIfEntered();
          setStudentPinError(result.error || '❌ Invalid candidate name or PIN. Please verify with your teacher.');
          return false;
        }
        if (result.student?.candidateNumber && !candidateNumber && !(isResume && detectedDraft?.candidateNumber)) {
          setCandidateNumber(result.student.candidateNumber);
        }
      } catch {
        setIsCheckingAttempt(false);
        exitFullscreenIfEntered();
        setStudentPinError('❌ Network error verifying student PIN. Please check your connection or contact your teacher.');
        return false;
      }
      setIsCheckingAttempt(false);
    }

    if (limitOneAttempt && resolvedQuizCode && (isResume || isExamMode)) {
      setIsCheckingAttempt(true);
      try {
        const attempt = await checkStudentAttemptSubmitted(
          resolvedQuizCode,
          candidateName,
          candidateClass,
          requireStudentPin ? studentPinInput.trim() : undefined,
          candidateNumber
        );
        if (didSubmitAttempt(attempt)) {
          setIsCheckingAttempt(false);
          exitFullscreenIfEntered();
          if (isResume) {
            setDetectedDraft(null);
            setLobbyError('🚫 Single Attempt Policy: Our records show you have already submitted this assessment.');
          } else {
            const timeStr = attempt.submittedAt
              ? new Date(attempt.submittedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
              : 'earlier';
            setAttemptBlockedMessage(
              `⛔ Access Denied: You have already completed and submitted this examination (${timeStr}). Multiple attempts are not permitted.`
            );
          }
          return false;
        }
      } catch (err) {
        console.warn('Could not verify single attempt lock:', err);
      } finally {
        setIsCheckingAttempt(false);
      }
    }

    return true;
  };

  const handleResumeDraft = async () => {
    if (!detectedDraft) return;
    setLobbyError(null);
    setStudentPinError(null);

    const exitFullscreenIfEntered = () => {
      if (typeof document !== 'undefined' && document.fullscreenElement) {
        document.exitFullscreen?.().catch(() => { });
      }
    };

    if (requireStudentPin) {
      const pin = studentPinInput.trim();
      if (!pin || pin.length !== 4 || isNaN(Number(pin))) {
        setStudentPinError('Please enter your valid 4-digit numeric PIN to resume your session.');
        return;
      }
    }

    if (securityEnabled && containerRef.current) {
      await requestSecureFullscreen();
    }

    let usedUnifiedEntry = false;
    if (isSupabaseConfigured() && !hasActiveTeacherSession() && resolvedQuizCode) {
      setIsCheckingAttempt(true);
      try {
        const entryRes = await enterStudentExamSession({
          quizCode: resolvedQuizCode,
          quizId: effectiveDraftQuizId,
          alternateQuizId: resolvedTestId && resolvedTestId !== effectiveDraftQuizId ? resolvedTestId : undefined,
          studentName: candidateName,
          studentClass: candidateClass,
          candidateNumber,
          studentPin: requireStudentPin ? studentPinInput.trim() : undefined,
          requireStudentPin,
          limitOneAttempt,
          acquireLock: true,
        });

        if (entryRes.status !== 'rpc_unavailable') {
          usedUnifiedEntry = true;
          if (entryRes.status === 'invalid_pin' || entryRes.status === 'pin_unconfigured') {
            exitFullscreenIfEntered();
            setStudentPinError(entryRes.error || '❌ Invalid candidate name or PIN. Please verify with your teacher.');
            return;
          }
          if (entryRes.status === 'already_submitted') {
            exitFullscreenIfEntered();
            setDetectedDraft(null);
            setLobbyError('🚫 Single Attempt Policy: Our records show you have already submitted this assessment.');
            return;
          }
          if (entryRes.status === 'locked_other_device') {
            exitFullscreenIfEntered();
            setLobbyError(entryRes.error || 'Active exam session belongs to another device.');
            return;
          }
          if (entryRes.student?.candidateNumber && !candidateNumber && !detectedDraft.candidateNumber) {
            setCandidateNumber(entryRes.student.candidateNumber);
          }
        }
      } finally {
        setIsCheckingAttempt(false);
      }
    }

    if (!usedUnifiedEntry) {
      const ok = await verifyEntryWithLegacyFallback(exitFullscreenIfEntered, true);
      if (!ok) return;
    }

    await applyRecoveredDraftState(detectedDraft);
  };

  const handleStartExam = async () => {
    if (!candidateName.trim()) {
      setLobbyError('Please enter candidate full name before beginning the examination.');
      return;
    }
    if (!candidateClass.trim()) {
      setLobbyError('Please select or specify your class / section.');
      return;
    }
    if (requireStudentPin) {
      const pin = studentPinInput.trim();
      if (!pin || pin.length !== 4 || isNaN(Number(pin))) {
        setStudentPinError('Please enter a valid 4-digit numeric PIN.');
        return;
      }
    }
    setLobbyError(null);
    setStudentPinError(null);
    setAttemptBlockedMessage(null);

    const exitFullscreenIfEntered = () => {
      if (typeof document !== 'undefined' && document.fullscreenElement) {
        document.exitFullscreen?.().catch(() => { });
      }
    };

    // Request fullscreen synchronously within the user click gesture before async network checks
    if (securityEnabled && containerRef.current) {
      await requestSecureFullscreen();
    }

    let usedUnifiedEntry = false;
    let recoveredCloudDraft: ExamDraftPayload | null = null;
    if (isSupabaseConfigured() && !hasActiveTeacherSession() && resolvedQuizCode) {
      setIsCheckingAttempt(true);
      try {
        const entryRes = await enterStudentExamSession({
          quizCode: resolvedQuizCode,
          quizId: effectiveDraftQuizId,
          alternateQuizId: resolvedTestId && resolvedTestId !== effectiveDraftQuizId ? resolvedTestId : undefined,
          studentName: candidateName,
          studentClass: candidateClass,
          candidateNumber,
          studentPin: requireStudentPin ? studentPinInput.trim() : undefined,
          requireStudentPin,
          limitOneAttempt: limitOneAttempt && isExamMode,
          acquireLock: true,
        });

        if (entryRes.status !== 'rpc_unavailable') {
          usedUnifiedEntry = true;
          if (entryRes.status === 'invalid_pin' || entryRes.status === 'pin_unconfigured') {
            exitFullscreenIfEntered();
            setStudentPinError(entryRes.error || '❌ Invalid candidate name or PIN. Please verify with your teacher.');
            return;
          }
          if (entryRes.status === 'already_submitted') {
            exitFullscreenIfEntered();
            const timeStr = entryRes.submittedAt
              ? new Date(entryRes.submittedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
              : 'earlier';
            setAttemptBlockedMessage(
              `⛔ Access Denied: You have already completed and submitted this examination (${timeStr}). Multiple attempts are not permitted.`
            );
            return;
          }
          if (entryRes.status === 'locked_other_device') {
            exitFullscreenIfEntered();
            setLobbyError(entryRes.error || 'Active exam session belongs to another device.');
            return;
          }
          if (entryRes.student?.candidateNumber && !candidateNumber) {
            setCandidateNumber(entryRes.student.candidateNumber);
          }
          if (entryRes.draft && entryRes.draft.status === 'in_progress' && Object.keys(entryRes.draft.answers || {}).length > 0) {
            recoveredCloudDraft = entryRes.draft;
          }
        }
      } finally {
        setIsCheckingAttempt(false);
      }
    }

    if (!usedUnifiedEntry) {
      const ok = await verifyEntryWithLegacyFallback(exitFullscreenIfEntered, false);
      if (!ok) return;
    }

    if (recoveredCloudDraft) {
      await applyRecoveredDraftState(recoveredCloudDraft);
      return;
    }

    // Shared school devices: if the saved sitting belongs to a different candidate,
    // purge the previous attempt (answers, strikes, receipt) before starting.
    const previousSession = getSavedExamState();
    if (
      previousSession &&
      shouldResetSessionForCandidate(previousSession, { candidateName, candidateNumber, candidateClass })
    ) {
      setAnswers({});
      setCurrentIndex(0);
      setFlaggedIndices(new Set());
      setAudioProgress({});
      setViolations([]);
      setIsSubmitted(false);
      setCompletedSubmission(null);
      setSyncStatus('idle');
      setSyncErrorMessage(null);
      setIsGrading(false);
      setIsLockedByProctor(false);
      setLockReason('');
      setLockTime('');
      setFullscreenExitCount(0);
      fullscreenExitCountRef.current = 0;
      setIsFullscreenGraceActive(false);
      setFullscreenGraceSecondsLeft(5);

      // Forensic telemetry belongs to the previous candidate too.
      answerChangeHistoryRef.current = [];
      questionTimeMapRef.current = {};
      currentQuestionEnterTimeRef.current = Date.now();
      activeQuestionIndexRef.current = 0;
      lastAnswerActionTimeRef.current = Date.now();
      try {
        Object.values(textChangeDebounceRef.current).forEach((timer) => clearTimeout(timer));
      } catch { }
      textChangeDebounceRef.current = {};
      isSubmittingRef.current = false;

      const previousIdentifier = buildStudentDraftIdentifier(
        previousSession.candidateName,
        previousSession.studentPin,
        previousSession.candidateClass
      );
      if (previousIdentifier) {
        clearExamDraft(
          resolvedQuizCode,
          effectiveDraftQuizId,
          previousIdentifier,
          previousSession.studentPin || undefined
        ).catch(() => { });
      }
      try {
        localStorage.removeItem(sessionKey);
        sessionStorage.removeItem(sessionKey);
      } catch { }
    }

    const now = Date.now();
    const durationToUseSec = (headerConfig?.durationMinutes ? headerConfig.durationMinutes * 60 : (timeLeft || 45 * 60));
    const end = now + durationToUseSec * 1000;
    setStartTime(now);
    setTargetEndTime(end);
    setTimeLeft(durationToUseSec);
    if (securityEnabled && containerRef.current && !document.fullscreenElement) {
      await requestSecureFullscreen();
    }
    lastSyncedCloudFingerprintRef.current = computeCloudDraftFingerprint({
      answers,
      flaggedIndices: Array.from(flaggedIndices),
      audioProgress,
      violationsCount: violations.length,
      strikeCount,
      isLockedByProctor,
      totalPenaltySeconds,
    });
    lastSyncedCloudAtRef.current = now;
    timerExpiryAutoSubmitTriggeredRef.current = false;
    setHasStarted(true);

    // Initial draft sync (jittered slightly because enter_student_exam_session already acquired exam_draft_locks)
    const initialDraftJitterMs = isSupabaseConfigured() && !hasActiveTeacherSession()
      ? 1500 + Math.floor(Math.random() * 3500)
      : 0;
    const triggerInitialDraftSync = () => {
      if (isSubmittedRef.current || isSubmittingRef.current) return;
      saveExamDraft({
        quizCode: resolvedQuizCode,
        quizId: effectiveDraftQuizId,
        studentName: candidateName,
        candidateNumber,
        candidateClass,
        studentPin: studentPinInput || undefined,
        answers,
        currentIndex,
        timeLeftSeconds: durationToUseSec,
        startTime: now,
        targetEndTime: end,
        flaggedIndices: Array.from(flaggedIndices),
        audioProgress,
        violations,
        lastSavedAt: new Date().toISOString(),
        status: 'in_progress',
      }).catch(() => { });
    };
    if (initialDraftJitterMs > 0) {
      setTimeout(triggerInitialDraftSync, initialDraftJitterMs);
    } else {
      triggerInitialDraftSync();
    }
  };

  // ─── 7. Question Navigation & Answers ──────────────────────────────────────
  const currentQuestion = questions[currentIndex];
  const totalMarks = questions.reduce((sum, q) => sum + (q.marks || 0), 0);

  // Active listening audio recording for IELTS persistent audio bar
  const currentAudioUrl = useMemo(() => {
    if (!currentQuestion) return null;
    return currentQuestion.audio_url || currentQuestion.sub_questions?.find((s) => s.audio_url)?.audio_url || null;
  }, [currentQuestion]);

  const currentAudioMeta = useMemo(() => {
    if (!currentQuestion) return null;
    return currentQuestion.audio_metadata || currentQuestion.sub_questions?.find((s) => s.audio_metadata)?.audio_metadata || null;
  }, [currentQuestion]);

  // Compute question range that uses this exact audioUrl (e.g. "Questions 1–5")
  const currentAudioQuestionRange = useMemo(() => {
    if (!currentAudioUrl || questions.length === 0) return '';
    const matchingNumbers: number[] = [];
    questions.forEach((q, idx) => {
      const qAudio = q.audio_url || q.sub_questions?.find((s) => s.audio_url)?.audio_url;
      if (qAudio === currentAudioUrl) {
        matchingNumbers.push(idx + 1);
      }
    });
    if (matchingNumbers.length === 0) return '';
    if (matchingNumbers.length === 1) return `Question ${matchingNumbers[0]}`;
    const minQ = Math.min(...matchingNumbers);
    const maxQ = Math.max(...matchingNumbers);
    const isConsecutive = matchingNumbers.length === (maxQ - minQ + 1);
    if (isConsecutive) {
      return `Questions ${minQ}–${maxQ}`;
    }
    return `Questions ${matchingNumbers.join(', ')}`;
  }, [currentAudioUrl, questions]);

  const handleAudioTimeUpdate = (url: string, time: number) => {
    setAudioProgress((prev) => {
      const current = prev[url] || { currentTime: 0, playedCount: 0 };
      if (Math.abs(current.currentTime - time) < 0.25) return prev;
      return {
        ...prev,
        [url]: { ...current, currentTime: time },
      };
    });
  };

  const handleAudioPlayCountChange = (url: string, _rem: number | null, playedCount: number) => {
    setAudioProgress((prev) => ({
      ...prev,
      [url]: { ...(prev[url] || { currentTime: 0, playedCount: 0 }), playedCount },
    }));
  };

  // Subject Domain Detection & Tool Visibility (Per-Question with exam fallback for mixed tests)
  const examDomainContext = useMemo(
    () => ({
      subject: headerConfig?.subject,
      subjectCode: headerConfig?.subjectCode,
      additionalMaterials: headerConfig?.additionalMaterials,
      title,
    }),
    [headerConfig, title]
  );

  const examFallbackDomain = useMemo(
    () => classifyExamFallbackDomain(examDomainContext),
    [examDomainContext]
  );

  const currentQuestionDomain = useMemo(
    () => classifyQuestionDomain(currentQuestion, undefined, examDomainContext),
    [currentQuestion, examDomainContext]
  );

  const isLanguageExam = currentQuestionDomain.isLanguage || (currentQuestionDomain.domain === 'general' && examFallbackDomain === 'language');

  const bookletResources = useMemo(
    () => buildBookletResources({ questions }),
    [questions]
  );

  const hasResourceBooklet = bookletResources.length > 0;

  const currentQuestionBookletTrigger = useMemo(
    () => getQuestionBookletTrigger(questions[currentIndex], currentIndex, bookletResources),
    [questions, currentIndex, bookletResources]
  );

  // Active Stimulus Passage detection for multi-question reading texts (e.g. Text 1 for Q1-Q4)
  // Restricted to language questions so STEM/Math questions never inherit reading passages in mixed exams
  const activeStimulusPassage = useMemo(() => {
    return resolveInheritedStimulusPassage(questions, currentIndex, {
      isLanguageExam,
      isCurrentStemOrMath: currentQuestionDomain.isStemOrMath,
      isQuestionStemOrMath: (q) => classifyQuestionDomain(q, undefined, examDomainContext).isStemOrMath,
      cleanStem: (raw, q) => cleanQuestionStem(raw, q.options),
    });
  }, [questions, currentIndex, isLanguageExam, currentQuestionDomain, examDomainContext]);

  const getStickyHeaderOffset = () => {
    const raw =
      typeof window !== 'undefined'
        ? getComputedStyle(document.documentElement).getPropertyValue('--sq-header-height')
        : '';
    return Math.max(56, parseInt(raw || '60', 10) || 60);
  };

  const handleScrollToQuestionStem = () => {
    if (questionTargetRef.current) {
      const yOffset = -(getStickyHeaderOffset() + 16);
      const y = questionTargetRef.current.getBoundingClientRect().top + window.pageYOffset + yOffset;
      window.scrollTo({ top: Math.max(0, y), behavior: 'smooth' });
    }
  };

  // Track when question stem has scrolled past top navigation header
  useEffect(() => {
    if (!hasStarted || isSubmitted) return;

    const handleScroll = () => {
      if (!questionTargetRef.current) return;
      const rect = questionTargetRef.current.getBoundingClientRect();
      setIsStemScrolledPast(rect.bottom < getStickyHeaderOffset());
    };

    window.addEventListener('scroll', handleScroll, { passive: true });
    return () => window.removeEventListener('scroll', handleScroll);
  }, [hasStarted, isSubmitted, currentIndex]);

  useEffect(() => {
    setIsStemScrolledPast(false);
  }, [currentIndex]);

  // ─── Interactive Table / Matching Matrix Parser ─────────────────────────
  const currentTable = useMemo(() => {
    if (!currentQuestion) return null;

    // Normalize newlines and unescape stringified newlines
    const qText = (currentQuestion.question_text || '')
      .replace(/\\n/g, '\n')
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n');

    if (!qText.includes('|')) return null;

    // Check if options are mere binary/grid header choices (e.g. ['Benar', 'Salah'] or ['True', 'False'])
    const hasBinaryOptions = Boolean(
      currentQuestion.options &&
      currentQuestion.options.length >= 2 &&
      currentQuestion.options.length <= 4 &&
      currentQuestion.options.every((opt) =>
        /^(?:benar|salah|true|false|sesuai|tidak\s*sesuai|setuju|tidak\s*setuju|ya|tidak|yes|no|b|s|t|f)$/i.test(
          opt.trim().replace(/^[A-E][.:\)\s]+/i, '').trim()
        )
      )
    );

    // If regular MCQ with distinct choices and question_style is explicitly Multiple Choice/Select, don't hijack as table
    if (
      currentQuestion.question_style !== 'Table Choice' &&
      !hasBinaryOptions &&
      currentQuestion.options &&
      currentQuestion.options.length > 0 &&
      (currentQuestion.question_style === 'Multiple Choice' || currentQuestion.question_style === 'Multiple Select')
    ) {
      return null;
    }

    const lines = qText.split('\n');

    const isSeparatorRow = (l: string) => {
      const clean = l.trim().replace(/^\|/, '').replace(/\|$/, '');
      const cells = clean.split('|').map((c) => c.trim());
      return cells.length > 0 && cells.every((c) => /^:?-+:?$/.test(c) || /^[-:\s]+$/.test(c));
    };

    const parseRow = (r: string) => {
      let clean = r.trim();
      if (clean.startsWith('|')) clean = clean.slice(1);
      if (clean.endsWith('|')) clean = clean.slice(0, -1);
      return clean.split('|').map((c) => c.trim());
    };

    interface TableCandidate {
      startLineIdx: number;
      endLineIdx: number;
      headerCells: string[];
      rows: { label: string; cells: string[] }[];
      isInteractive: boolean;
    }

    const parseTableBlock = (rawLines: string[], startIdx: number, endIdx: number): TableCandidate | null => {
      const rawRows = rawLines.filter((l) => l.trim().length > 0 && !isSeparatorRow(l));
      if (rawRows.length < 2) return null;

      let headerCells = parseRow(rawRows[0]);
      if (headerCells.length < 2) return null;

      let rows = rawRows.slice(1).map((r) => {
        const cells = parseRow(r);
        return { label: cells[0] || '', cells: cells.slice(1) };
      });

      // If 4+ columns: [No., <Statement/Upaya/etc.>, Benar, Salah]
      // where col 0 is index / number and remaining columns are choices, merge col 0 into col 1
      if (
        headerCells.length >= 4 &&
        /^(?:no\.?|#|nomor)$/i.test(headerCells[0]) &&
        (
          /^(?:pernyataan|statement|aspek|kategori|pernyataan\/masalah|upaya|kebijakan|masalah|kegiatan|tindakan|item)$/i.test(headerCells[1]) ||
          currentQuestion.question_style === 'Table Choice' ||
          headerCells.slice(2).some((h) =>
            /^(?:benar|salah|true|false|ya|tidak|yes|no|sesuai|tidak\s*sesuai|setuju|tidak\s*setuju|agree|disagree|tepat|tidak\s*tepat|fakta|opini|b|s|t|f)$/i.test(
              h.replace(/[\(\)\[\]]/g, ' ').trim()
            )
          )
        )
      ) {
        headerCells = [headerCells[1], ...headerCells.slice(2)];
        rows = rawRows.slice(1).map((r) => {
          const cells = parseRow(r);
          const num = cells[0] ? `${cells[0]}. ` : '';
          return {
            label: `${num}${cells[1] || ''}`.trim(),
            cells: cells.slice(2),
          };
        });
      }

      const colChoices = headerCells.slice(1).map((h) => h.toLowerCase().trim());
      const hasInteractiveHeaders = colChoices.some((h) => {
        const clean = h.replace(/[\(\)\[\]]/g, ' ').trim();
        return (
          /^(?:benar|salah|true|false|ya|tidak|yes|no|sesuai|tidak\s*sesuai|setuju|tidak\s*setuju|agree|disagree|tepat|tidak\s*tepat|fakta|opini|b|s|t|f)$/i.test(clean) ||
          /\b(?:benar|salah|true|false|sesuai|setuju|agree|disagree)\b/i.test(clean)
        );
      });

      const hasInteractiveCells = rows.some((row) =>
        row.cells.some((cell) => /\[\s*[✓xX]?\s*\]|☐|☑/i.test(cell) || cell.trim() === '' || cell.trim() === '-')
      );

      const hasStemKeywords =
        /\[matching/i.test(qText) ||
        /menjodohkan/i.test(qText) ||
        /benar[\s/]*salah/i.test(qText) ||
        /true[\s/]*false/i.test(qText) ||
        /sesuai[\s/]*tidak\s*sesuai/i.test(qText) ||
        /centang\s*(?:kolom|pada)/i.test(qText) ||
        /pilihlah\s*(?:salah\s*satu|kolom)/i.test(qText) ||
        /click\s+[a-z\s]+\s+for\s+each/i.test(qText);

      const isInteractive =
        currentQuestion.question_style === 'Table Choice' ||
        hasInteractiveHeaders ||
        (hasStemKeywords && (hasInteractiveCells || colChoices.length >= 2));

      return {
        startLineIdx: startIdx,
        endLineIdx: endIdx,
        headerCells,
        rows: rows.filter((r) => r.label.trim().length > 0),
        isInteractive,
      };
    };

    const tableBlocks: TableCandidate[] = [];
    let curTableLines: string[] = [];
    let curStartIdx = -1;

    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      const isPipe = trimmed.startsWith('|') || (trimmed.match(/\|/g) || []).length >= 2;
      if (isPipe) {
        if (curTableLines.length === 0) curStartIdx = i;
        curTableLines.push(lines[i]);
      } else {
        if (curTableLines.length >= 2) {
          const candidate = parseTableBlock(curTableLines, curStartIdx, i);
          if (candidate) tableBlocks.push(candidate);
        }
        curTableLines = [];
        curStartIdx = -1;
      }
    }

    if (curTableLines.length >= 2) {
      const candidate = parseTableBlock(curTableLines, curStartIdx, lines.length);
      if (candidate) tableBlocks.push(candidate);
    }

    if (tableBlocks.length === 0) return null;

    // Pick the interactive table candidate (searching from bottom up since response tables follow stimulus tables)
    const chosen = tableBlocks.slice().reverse().find((tb) => tb.isInteractive);
    if (!chosen || !chosen.isInteractive || chosen.rows.length === 0) return null;

    // All lines before chosen.startLineIdx belong to preTableText (which keeps stimulus data tables!)
    const preText = lines.slice(0, chosen.startLineIdx).join('\n').trim();

    return {
      headerCells: chosen.headerCells,
      rows: chosen.rows,
      preTableText: preText,
      isInteractive: true,
    };
  }, [currentQuestion]);

  const isMultiSelect = useMemo(() => {
    if (!currentQuestion) return false;

    // Guard: If all options are combination bundles (e.g. "A. 1 dan 2", "B. 1, 2, dan 3"),
    // this is a SINGLE-SELECT Multiple Choice question.
    const isCombinationMcq = Boolean(
      currentQuestion.options &&
      currentQuestion.options.length > 0 &&
      currentQuestion.options.every((opt) => /^[A-Ea-e][.:\s]+(?:\d+|[I|V|X]+)\s*(?:dan|and|,)/i.test(opt.trim()))
    );
    if (isCombinationMcq) return false;

    const stem = (currentQuestion.question_text || '').toLowerCase();
    const markPoints = (currentQuestion.mark_scheme as any)?.marking_points || [];
    const acceptable = (currentQuestion.mark_scheme as any)?.acceptable_answers || [];
    const allCand = [...(Array.isArray(markPoints) ? markPoints : []), ...(Array.isArray(acceptable) ? acceptable : [])];
    const targetLetters = extractMultiSelectTargetLetters(allCand);
    return (
      currentQuestion.question_style === 'Multiple Select' ||
      targetLetters.length >= 2 ||
      stem.includes('[multiple select]') ||
      stem.includes('multiple select') ||
      stem.includes('more than one correct answer') ||
      stem.includes('more than one answer') ||
      stem.includes('tick (✓) on every correct answer') ||
      stem.includes('pilihan ganda kompleks') ||
      stem.includes('select all that apply') ||
      stem.includes('pilih semua kesimpulan yang benar') ||
      stem.includes('pilih semua pernyataan yang benar') ||
      stem.includes('pilih semua kesimpulan') ||
      stem.includes('pilihlah semua')
    );
  }, [currentQuestion]);

  // ─── Reading Passage and Question Prompt Separation ──────────────────────
  const { passageText, promptText } = useMemo(() => {
    if (!currentQuestion) return { passageText: null, promptText: '' };
    const rawStem = currentTable ? currentTable.preTableText : currentQuestion.question_text || '';
    const hasSubQuestions = Boolean(currentQuestion.sub_questions && currentQuestion.sub_questions.length > 0);
    return splitPassageAndPrompt(rawStem, currentQuestion.options, {
      allowParagraphHeuristic: Boolean(isLanguageExam && !hasSubQuestions),
    });
  }, [currentQuestion, currentTable, isLanguageExam]);

  const activeReadingPassage = activeStimulusPassage || passageText;
  const [readingLayoutMode, setReadingLayoutMode] = useState<'split' | 'stacked'>('split');

  const isReadingSplitActive = Boolean(
    activeReadingPassage && activeReadingPassage.length >= 600 && readingLayoutMode === 'split'
  );

  const minWordTarget = useMemo(() => {
    const text = `${currentQuestion?.question_text || ''}\n${promptText || ''}`;
    const match = text.match(/(?:write|minimum(?:\s+of)?)\s+(?:at\s+least\s+)?(\d{2,4})\s+words/i);
    return match ? parseInt(match[1], 10) : null;
  }, [currentQuestion, promptText]);

  const isWritingEssayTask = Boolean(
    minWordTarget !== null || (/^writing\b/i.test(currentQuestion?.topic || '') && isLanguageExam)
  );

  const isCurrentMcq = Boolean(
    currentQuestion &&
    currentQuestion.question_style !== 'Table Choice' &&
    (currentQuestion.question_style === 'Multiple Choice' ||
      currentQuestion.question_style === 'Multiple Select' ||
      (currentQuestion.options && currentQuestion.options.length > 0 && currentQuestion.question_style !== 'Structured')) &&
    currentQuestion.options &&
    currentQuestion.options.length > 0
  );

  const hasCurrentSubQuestions = Boolean(
    currentQuestion &&
    currentQuestion.sub_questions &&
    currentQuestion.sub_questions.length > 0 &&
    !currentTable &&
    !isCurrentMcq
  );

  const isCurrentInlineGap = Boolean(
    !isCurrentMcq && !hasCurrentSubQuestions && !currentTable && hasInlineGaps(promptText)
  );

  const hasCurrentBlankDataTable = Boolean(
    currentQuestion && hasBlankDataTableCells(currentQuestion.data_tables)
  );
  const shouldShowCurrentDataTables = Boolean(
    currentQuestion?.data_tables &&
    currentQuestion.data_tables.length > 0 &&
    !currentTable &&
    (hasCurrentBlankDataTable || !hasMarkdownTable(promptText))
  );
  const shouldStripStaticMarkdownTable = Boolean(
    shouldShowCurrentDataTables && hasCurrentBlankDataTable && hasMarkdownTable(promptText)
  );
  const stemDisplayText = shouldStripStaticMarkdownTable ? stripMarkdownTables(promptText) : promptText;
  const dataTableAnswerKey: string | number = hasCurrentSubQuestions
    ? `${currentIndex}_table`
    : currentIndex;
  const currentDataTableAnswers = useMemo(
    () => parseTableCellAnswers(answers[dataTableAnswerKey]),
    [answers, dataTableAnswerKey]
  );

  const handleDataTableCellChange = (
    targetKey: string | number,
    cellKey: string,
    val: string
  ) => {
    if (isSubmitted || isGrading || isSubmittingRef.current || (isExamMode && timeLeft <= 0)) return;
    const prevRaw = answers[targetKey];
    const nextMap = { ...parseTableCellAnswers(prevRaw), [cellKey]: val };
    const nextSerialized = JSON.stringify(nextMap);
    recordAnswerChange(currentIndex, prevRaw, nextSerialized);
    setAnswers((prev) => ({
      ...prev,
      [targetKey]: nextSerialized,
    }));
  };

  const currentTableSelections = useMemo(() => {
    const map: Record<string, string> = {};
    if (!currentTable) return map;
    const rawVal = String(answers[currentIndex] || '');
    if (!rawVal) return map;
    const parts = rawVal.split(';');
    for (const p of parts) {
      const idx = p.lastIndexOf(':');
      if (idx !== -1) {
        const rowLabel = p.slice(0, idx).trim();
        const colVal = p.slice(idx + 1).trim();
        if (rowLabel && colVal) {
          map[rowLabel] = colVal;
        }
      }
    }
    return map;
  }, [currentTable, answers, currentIndex]);

  const handleTableSelectCell = (rowLabel: string, colName: string) => {
    if (isSubmitted || isGrading || isSubmittingRef.current || (isExamMode && timeLeft <= 0) || !currentTable) return;
    const nextMap = { ...currentTableSelections };
    if (nextMap[rowLabel] === colName) {
      delete nextMap[rowLabel];
    } else {
      nextMap[rowLabel] = colName;
    }

    const serialized = currentTable.rows
      .filter((r) => nextMap[r.label])
      .map((r) => `${r.label}: ${nextMap[r.label]}`)
      .join('; ');

    const prevVal = answers[currentIndex];
    recordAnswerChange(currentIndex, prevVal, serialized);
    setAnswers((prev) => ({ ...prev, [currentIndex]: serialized }));
  };

  const handleClearTable = () => {
    if (isSubmitted || isGrading || isSubmittingRef.current || (isExamMode && timeLeft <= 0)) return;
    const prevVal = answers[currentIndex];
    recordAnswerChange(currentIndex, prevVal, '');
    setAnswers((prev) => ({ ...prev, [currentIndex]: '' }));
  };

  const handleSelectOption = (optionIndex: number) => {
    if (isSubmitted || isGrading || isSubmittingRef.current || (isExamMode && timeLeft <= 0)) return;
    const prevVal = answers[currentIndex];
    if (isMultiSelect) {
      const letter = String.fromCharCode(65 + optionIndex);
      const currentVal = String(answers[currentIndex] || '');
      const currentLetters = currentVal.toUpperCase().match(/[A-Z]/g) || [];
      const set = new Set(currentLetters);
      if (set.has(letter)) {
        set.delete(letter);
      } else {
        set.add(letter);
      }
      const sorted = Array.from(set).sort().join(', ');
      recordAnswerChange(currentIndex, prevVal, sorted);
      setAnswers((prev) => ({ ...prev, [currentIndex]: sorted }));
    } else {
      recordAnswerChange(currentIndex, prevVal, optionIndex);
      setAnswers((prev) => ({ ...prev, [currentIndex]: optionIndex }));
    }
  };

  const handleTextAnswerChange = (val: string) => {
    if (isSubmitted || isGrading || isSubmittingRef.current || (isExamMode && timeLeft <= 0)) return;
    setAnswers((prev) => ({ ...prev, [currentIndex]: val }));

    if (textChangeDebounceRef.current[currentIndex]) {
      clearTimeout(textChangeDebounceRef.current[currentIndex]);
    }
    const prevVal = answers[currentIndex];
    textChangeDebounceRef.current[currentIndex] = setTimeout(() => {
      recordAnswerChange(currentIndex, prevVal, val);
    }, 700);
  };

  const handleSubAnswerChange = (subKey: string, val: string) => {
    if (isSubmitted || isGrading || isSubmittingRef.current || (isExamMode && timeLeft <= 0)) return;
    setAnswers((prev) => ({ ...prev, [subKey]: val }));

    if (textChangeDebounceRef.current[subKey]) {
      clearTimeout(textChangeDebounceRef.current[subKey]);
    }
    const prevVal = answers[subKey];
    textChangeDebounceRef.current[subKey] = setTimeout(() => {
      recordAnswerChange(currentIndex, prevVal, val);
    }, 700);
  };

  const handleInsertSymbol = (targetKey: string | number, item: QuickSymbolItem) => {
    if (isSubmitted || isGrading || isSubmittingRef.current || (isExamMode && timeLeft <= 0)) return;
    const keyStr = String(targetKey);
    const elem = structuredTextareaRefs.current[keyStr];
    const currentVal = elem ? elem.value : String(answers[targetKey] || '');
    const { nextValue, nextCursorPos } = applySymbolInsertion(
      currentVal,
      elem?.selectionStart,
      elem?.selectionEnd,
      item
    );

    recordAnswerChange(currentIndex, currentVal, nextValue);
    setAnswers((prev) => ({ ...prev, [targetKey]: nextValue }));

    if (elem) {
      requestAnimationFrame(() => {
        elem.focus();
        elem.setSelectionRange(nextCursorPos, nextCursorPos);
      });
    }
  };

  const toggleMathHelperBar = (targetKey: string | number, currentVisible: boolean) => {
    const keyStr = String(targetKey);
    setManualMathHelperTargets((prev) => ({ ...prev, [keyStr]: !currentVisible }));
  };

  const renderMathHelperToggleButton = (targetKey: string | number, currentVisible: boolean) => (
    <button
      type="button"
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => toggleMathHelperBar(targetKey, currentVisible)}
      style={{
        background: currentVisible ? 'rgba(99, 102, 241, 0.14)' : 'transparent',
        border: '1px solid var(--color-border)',
        borderRadius: 'var(--radius-sm)',
        padding: '1px 7px',
        fontSize: '0.7rem',
        fontWeight: 700,
        cursor: 'pointer',
        color: currentVisible ? 'var(--color-primary-500)' : 'var(--color-text-secondary)',
      }}
      title={currentVisible ? 'Hide math & formula buttons' : 'Show math, subscript & fraction helpers'}
    >
      {currentVisible ? 'Hide Σ Math' : 'Σ Math'}
    </button>
  );

  const renderQuickSymbolToolbar = (
    targetKey: string | number,
    domain: 'math' | 'chemistry' | 'science' | 'language' | 'general',
    compact = false
  ) => {
    const effectiveDomain = domain === 'chemistry' || domain === 'science' ? domain : 'math';
    const symbols = getQuickSymbolsForDomain(effectiveDomain);
    return (
      <div
        className="sq-symbol-toolbar"
        style={{ display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center', marginBottom: compact ? 8 : 10 }}
      >
        <span style={{ fontSize: '0.75rem', fontWeight: 700, color: 'var(--color-text-secondary)', marginRight: 4 }}>
          Insert:
        </span>
        {symbols.map((item) => (
          <button
            key={item.label}
            type="button"
            className="sq-sym-pill"
            style={{
              background: 'var(--color-surface-elevated)',
              border: '1px solid var(--color-border)',
              borderRadius: 'var(--radius-sm)',
              padding: compact ? '2px 6px' : '2px 8px',
              fontSize: compact ? '0.75rem' : '0.8125rem',
              cursor: 'pointer',
              color: 'var(--color-text-primary)',
            }}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => handleInsertSymbol(targetKey, item)}
            title={item.title}
          >
            {item.label}
          </button>
        ))}
      </div>
    );
  };

  const handleToggleFlag = () => {
    setFlaggedIndices((prev) => {
      const next = new Set(prev);
      if (next.has(currentIndex)) next.delete(currentIndex);
      else next.add(currentIndex);
      return next;
    });
  };

  // ─── 8. Scoring & Analytics ────────────────────────────────────────────────
  const calculateResults = () => {
    if (completedSubmission) {
      const earned = completedSubmission.score;
      const total = completedSubmission.totalMarks;
      const pct = completedSubmission.percentage;
      const topicStats: Record<string, { earned: number; total: number }> = {};
      Object.entries(completedSubmission.topicBreakdown).forEach(([k, v]) => {
        topicStats[k] = { earned: v.earnedMarks, total: v.totalMarks };
      });
      return { mcqEarned: earned, mcqTotal: total, percentage: pct, topicStats, questionResults: completedSubmission.questionResults };
    }

    let mcqEarned = 0;
    let mcqTotal = 0;
    const topicStats: Record<string, { earned: number; total: number }> = {};

    questions.forEach((q, idx) => {
      const topic = q.topic || 'General';
      if (!topicStats[topic]) topicStats[topic] = { earned: 0, total: 0 };
      topicStats[topic].total += q.marks || 1;
      mcqTotal += q.marks || 1;

      if (answers[idx] !== undefined) {
        mcqEarned += q.marks || 1;
        topicStats[topic].earned += q.marks || 1;
      }
    });

    const percentage = mcqTotal > 0 ? Math.round((mcqEarned / mcqTotal) * 100) : 100;
    return { mcqEarned, mcqTotal, percentage, topicStats, questionResults: [] };
  };



  // Format mm:ss
  const formatTimer = (seconds: number) => {
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    return `${m < 10 ? '0' : ''}${m}:${s < 10 ? '0' : ''}${s}`;
  };

  // ─── Loading / Grading / Error Screens ─────────────────────────────────────
  if (loading && !(isSubmitted && completedSubmission)) {
    const displayCode = (resolvedQuizCode || testIdOrCode || '').trim().toUpperCase();
    const isQueuing = loadingStage === 'queuing';
    return (
      <div className="student-quiz-loading-screen" role="status" aria-live="polite">
        <div className="sq-loading-card">
          {displayCode && displayCode !== 'EXAM' && (
            <div className="sq-loading-code-pill">
              <span className="sq-loading-live-dot" aria-hidden="true" />
              <span>Exam Code: {displayCode}</span>
            </div>
          )}

          <div className="sq-loader-orbit" aria-hidden="true">
            <div className="sq-loader-ring" />
            <div className="sq-loader-pulse" />
            <img
              src="/favicon.svg"
              alt="ICM"
              className="sq-loader-lotus"
              onError={(e) => {
                (e.currentTarget as HTMLImageElement).src = DEFAULT_SCHOOL_LOGO;
              }}
            />
          </div>

          <h2 className="sq-loading-title">
            {isQueuing ? 'Securing Exam Connection…' : 'Fetching Questions & Formulas…'}
          </h2>
          <p className="sq-loading-subtitle">
            {isQueuing
              ? 'Preparing your assessment seat cleanly across the school network.'
              : 'Downloading questions, diagrams, and reference sheets.'}
          </p>

          <div className="sq-loading-bar" aria-hidden="true">
            <div className="sq-loading-bar-fill" />
          </div>

          <div className="sq-loading-steps">
            <span className={`sq-loading-step ${isQueuing ? 'is-active' : 'is-done'}`}>
              {isQueuing ? '●' : '✓'} Securing connection
            </span>
            <span className="sq-loading-step-sep" aria-hidden="true">→</span>
            <span className={`sq-loading-step ${!isQueuing ? 'is-active' : ''}`}>
              {!isQueuing ? '●' : '○'} Fetching paper
            </span>
          </div>

          <p className="sq-loading-hint">
            Please keep this tab open and do not refresh.
          </p>

          {isSlowLoading && (
            <div className="sq-loading-slow-box">
              <span>Still connecting — heavy exam traffic can take a few extra seconds.</span>
              {onExit && (
                <button
                  type="button"
                  className="sq-loading-back-btn"
                  onClick={onExit}
                >
                  ← Back to Portal
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    );
  }

  if (isGrading) {
    return (
      <div className="student-quiz-loading-screen animate-fade-in">
        <div className="student-quiz-spinner" style={{ borderTopColor: '#8b5cf6' }} />
        <h2>Evaluating Assessment Results...</h2>
        <p>{gradingProgressText || 'Analyzing responses with Deterministic Matcher & AI Examiner'}</p>
      </div>
    );
  }

  const handleRefreshScheduledOrPausedStatus = async () => {
    if (!testIdOrCode) return;
    setLoading(true);
    try {
      if (isSupabaseConfigured() && !hasActiveTeacherSession()) {
        setLoadingStage('queuing');
        const refreshJitterMs = 1000 + Math.floor(Math.random() * 5000);
        await new Promise((r) => setTimeout(r, refreshJitterMs));
      }
      setLoadingStage('fetching');
      clearQuizMemoryCache(testIdOrCode);
      if (resolvedQuizCode) clearQuizMemoryCache(resolvedQuizCode);
      const refreshed = await resolveStudentQuiz(testIdOrCode);
      if (!refreshed) {
        setError(`Quiz "${testIdOrCode}" not found. Please check your quiz code with your teacher.`);
        return;
      }

      if (refreshed.serverNow) {
        const serverMs = Date.parse(refreshed.serverNow);
        if (Number.isFinite(serverMs)) {
          setServerClockOffsetMs(serverMs - Date.now());
        }
      }
      setScheduledWindow({
        startAt: refreshed.scheduledStartAt ?? null,
        endAt: refreshed.scheduledEndAt ?? null,
      });

      const refreshedStatus: EffectiveQuizStatus =
        refreshed.scheduleStatus || (refreshed.isActive === false ? 'paused' : 'active');

      if (refreshedStatus !== 'active') {
        setIsQuizPaused(true);
        setScheduleBlockStatus(refreshedStatus);
        setTitle(refreshed.title || title);
        return;
      }

      if (refreshed.questions.length === 0) {
        setError(`No questions found for quiz "${testIdOrCode}". Please check your quiz code with your teacher.`);
        return;
      }

      setIsQuizPaused(false);
      setScheduleBlockStatus(null);
      setQuestions(refreshed.questions);
      const resolvedDuration = refreshed.durationMinutes || refreshed.headerConfig?.durationMinutes || 45;
      setHeaderConfig(
        refreshed.headerConfig
          ? { ...refreshed.headerConfig, durationMinutes: resolvedDuration }
          : {
            title: refreshed.title || title || 'Examination',
            schoolName: '',
            subject: 'Assessment',
            subjectCode: '',
            durationMinutes: resolvedDuration,
            instructions: '',
          }
      );
      setTimeLeft(resolvedDuration * 60);
      if (refreshed.isExamMode !== undefined) setIsExamMode(refreshed.isExamMode);
      if (refreshed.showInstantSolutions !== undefined) setShowInstantSolutions(Boolean(refreshed.showInstantSolutions));
      if (refreshed.allowStudentScriptDownload !== undefined) setAllowStudentScriptDownload(Boolean(refreshed.allowStudentScriptDownload));
      if (refreshed.securityEnabled !== undefined) setSecurityEnabled(refreshed.securityEnabled);
      if (refreshed.enableWatermark !== undefined) setEnableWatermark(refreshed.enableWatermark);
      if (refreshed.enableMultiMonitorDetection !== undefined) setEnableMultiMonitorDetection(refreshed.enableMultiMonitorDetection);
      if (refreshed.requireTeacherUnlock !== undefined) setRequireTeacherUnlock(refreshed.requireTeacherUnlock);
      if (refreshed.requireStudentPin !== undefined) setRequireStudentPin(refreshed.requireStudentPin);
      if (refreshed.limitOneAttempt !== undefined) setLimitOneAttempt(refreshed.limitOneAttempt);
      if (refreshed.teacherPinHash) setTeacherPinHash(refreshed.teacherPinHash);
    } catch (e) {
      console.warn('Refresh status check error:', e);
    } finally {
      setLoading(false);
    }
  };

  if (isQuizPaused && !hasStarted && !isSubmitted) {
    const startMs = parseScheduleTimestamp(scheduledWindow.startAt);
    const effectiveNowMs = waitingTickNowMs + serverClockOffsetMs;
    const remainingMs = startMs !== null ? Math.max(0, startMs - effectiveNowMs) : null;
    const isScheduledView = scheduleBlockStatus === 'scheduled';
    const isClosedView = scheduleBlockStatus === 'closed';
    const scheduleSummary = formatScheduleWindowLabel(scheduledWindow.startAt, scheduledWindow.endAt);
    const isCountdownDone = isScheduledView && remainingMs !== null && remainingMs <= 0;

    return (
      <div className="student-quiz-error-screen animate-fade-in">
        <div className="error-icon" style={{ fontSize: '3rem' }}>
          {isScheduledView ? '🕒' : isClosedView ? '🔒' : '⏸️'}
        </div>
        <h2>
          {isScheduledView
            ? 'Assessment Scheduled'
            : isClosedView
              ? 'Exam Entry Window Closed'
              : 'Assessment Temporarily Paused'}
        </h2>
        <p style={{ maxWidth: '460px', margin: '8px auto 12px', lineHeight: 1.55 }}>
          {isScheduledView ? (
            <>
              <strong>{title || resolvedQuizCode}</strong> has not opened yet. Click{' '}
              <strong>{isCountdownDone ? 'Enter Exam' : 'Check Status'}</strong> once the countdown completes.
            </>
          ) : isClosedView ? (
            <>
              The entry window for <strong>{title || resolvedQuizCode}</strong> has closed. New candidates can no longer start this session.
            </>
          ) : (
            <>
              The instructor has paused access to <strong>{title || resolvedQuizCode}</strong>. Submissions are currently closed. Please wait for your invigilator or teacher to activate the exam session.
            </>
          )}
        </p>

        {scheduleSummary && (isScheduledView || isClosedView) && (
          <div
            style={{
              display: 'inline-flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: '6px',
              padding: '12px 20px',
              borderRadius: '12px',
              border: '1px solid var(--color-border, #e2e8f0)',
              background: 'var(--color-surface-elevated, #f8fafc)',
              marginBottom: '18px',
              minWidth: '250px',
            }}
          >
            {isScheduledView && remainingMs !== null && (
              <div
                style={{
                  fontSize: '1.65rem',
                  fontWeight: 800,
                  fontVariantNumeric: 'tabular-nums',
                  letterSpacing: '0.04em',
                  color: isCountdownDone ? '#059669' : '#4f46e5',
                }}
              >
                {isCountdownDone ? 'Ready to Enter' : `Starts in ${formatScheduleCountdown(remainingMs)}`}
              </div>
            )}
            <div style={{ fontSize: '0.84rem', fontWeight: 600, color: 'var(--color-text-secondary, #475569)' }}>
              🗓️ {scheduleSummary} ({getLocalTimezoneLabel()})
            </div>
          </div>
        )}

        <div style={{ display: 'flex', gap: '12px', justifyContent: 'center', flexWrap: 'wrap' }}>
          <button
            type="button"
            className="sq-btn sq-btn-primary"
            onClick={handleRefreshScheduledOrPausedStatus}
            style={{ minWidth: '165px' }}
          >
            {isCountdownDone ? '▶ Enter Exam' : '↻ Check Status'}
          </button>
          {onExit && (
            <button
              type="button"
              className="sq-btn sq-btn-secondary"
              onClick={onExit}
            >
              ← Back to Portal
            </button>
          )}
        </div>
      </div>
    );
  }

  if (!(isSubmitted && completedSubmission) && (error || (!loading && questions.length === 0))) {
    return (
      <div className="student-quiz-error-screen">
        <div className="error-icon">⚠️</div>
        <h2>Assessment Unavailable</h2>
        <p>{error || `No questions found for this exam. Please check your quiz code with your teacher.`}</p>
        {onExit && (
          <button className="sq-btn sq-btn-primary" onClick={onExit} style={{ marginTop: 16 }}>
            ← Back to Portal
          </button>
        )}
      </div>
    );
  }

  // ─── Ready to Start / Lobby Screen ─────────────────────────────────────────
  if (!hasStarted) {
    return (
      <div className="student-lobby-wrap animate-fade-in" ref={containerRef}>
        <div className="student-lobby-card animate-scale-up">
          {/* Institutional Header Logos */}
          <div
            className="student-lobby-brand-row"
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '16px',
              marginBottom: '18px',
              flexWrap: 'wrap',
            }}
          >
            <div
              style={{
                background: '#ffffff',
                padding: '6px 14px',
                borderRadius: '12px',
                border: '1px solid rgba(0, 0, 0, 0.08)',
                boxShadow: '0 2px 8px rgba(0, 0, 0, 0.04)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
              title="Insan Cendekia Madani"
            >
              <img
                src={ICM_LOGO_PATH}
                alt="ICM"
                style={{ height: '36px', width: 'auto', maxWidth: '140px', objectFit: 'contain', display: 'block' }}
                onError={(e) => {
                  (e.currentTarget as HTMLImageElement).src = DEFAULT_SCHOOL_LOGO;
                }}
              />
            </div>
            <div
              style={{
                background: '#ffffff',
                padding: '6px 14px',
                borderRadius: '12px',
                border: '1px solid rgba(0, 0, 0, 0.08)',
                boxShadow: '0 2px 8px rgba(0, 0, 0, 0.04)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
              title="Cambridge Assessment International Education"
            >
              <img
                src={CAMBRIDGE_LOGO_PATH}
                alt="Cambridge Assessment"
                style={{ height: '36px', width: 'auto', maxWidth: '140px', objectFit: 'contain', display: 'block' }}
                onError={(e) => {
                  (e.currentTarget as HTMLImageElement).src = DEFAULT_CAMBRIDGE_LOGO;
                }}
              />
            </div>
          </div>

          <div className="student-lobby-header">
            <h1 className="student-lobby-title">{title}</h1>
            <p className="student-lobby-subtitle">
              {headerConfig?.subject || 'Assessment'} {headerConfig?.subjectCode ? `(${headerConfig.subjectCode})` : ''} • {questions.length} Questions • {totalMarks} Total Marks
            </p>
          </div>

          {/* Prominent Assessment Duration Highlight */}
          <div
            className="student-lobby-duration-highlight"
            style={{
              background: 'linear-gradient(135deg, rgba(37, 99, 235, 0.06) 0%, rgba(99, 102, 241, 0.1) 100%)',
              border: '1.5px solid rgba(59, 130, 246, 0.3)',
              borderRadius: 'var(--radius-lg, 12px)',
              padding: '14px 18px',
              marginBottom: '20px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '16px',
              boxShadow: '0 2px 8px rgba(37, 99, 235, 0.04)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
              <div
                style={{
                  width: '40px',
                  height: '40px',
                  borderRadius: '10px',
                  background: 'rgba(37, 99, 235, 0.12)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  fontSize: '1.4rem',
                  flexShrink: 0,
                }}
              >
                ⏱️
              </div>
              <div>
                <strong style={{ fontSize: '0.8125rem', color: 'var(--color-text-primary)', display: 'block' }}>
                  Assessment Duration
                </strong>
                <p style={{ fontSize: '0.75rem', color: 'var(--color-text-tertiary)', margin: '2px 0 0' }}>
                  {isExamMode ? 'Allocated examination working time' : 'Self-paced practice session'}
                </p>
              </div>
            </div>
            <div
              style={{
                padding: '6px 14px',
                borderRadius: '999px',
                background: '#ffffff',
                border: '1.5px solid rgba(37, 99, 235, 0.35)',
                boxShadow: '0 2px 8px rgba(37, 99, 235, 0.1)',
                whiteSpace: 'nowrap',
              }}
            >
              <span
                style={{
                  fontSize: '1.15rem',
                  fontWeight: 900,
                  color: '#1d4ed8',
                  letterSpacing: '-0.01em',
                  fontVariantNumeric: 'tabular-nums',
                }}
              >
                {isExamMode ? `${effectiveDurationMinutes} Minutes Total` : 'Self-Paced Practice'}
              </span>
            </div>
          </div>

          {headerConfig?.instructions && (() => {
            const instBlocks = parseInstructionLines(headerConfig.instructions);
            if (instBlocks.length === 0) return null;

            const groupedNodes: React.ReactNode[] = [];
            let bulletBuf: string[] = [];
            const flushBullets = (keyPrefix: string) => {
              if (bulletBuf.length === 0) return;
              const items = [...bulletBuf];
              bulletBuf = [];
              groupedNodes.push(
                <ul key={keyPrefix} className="student-lobby-inst-list">
                  {items.map((text, bi) => (
                    <li key={bi}>
                      <ExamMathText content={text} />
                    </li>
                  ))}
                </ul>
              );
            };

            instBlocks.forEach((b, idx) => {
              if (b.type === 'bullet') {
                bulletBuf.push(b.text);
              } else {
                flushBullets(`ul-${idx}`);
                groupedNodes.push(
                  <div key={`p-${idx}`} className="student-lobby-inst-line">
                    <ExamMathText content={b.text} />
                  </div>
                );
              }
            });
            flushBullets('ul-end');

            return (
              <div className="student-lobby-instructions" style={{ marginBottom: '14px' }}>
                <strong>Instructions to Candidate:</strong>
                <div className="student-lobby-inst-body">{groupedNodes}</div>
              </div>
            );
          })()}

          {/* Security & Invigilator Rules */}
          <div
            className="student-lobby-security-callout"
            style={{
              background: 'rgba(245, 158, 11, 0.08)',
              border: '1.5px solid rgba(245, 158, 11, 0.35)',
              borderRadius: 'var(--radius-lg, 12px)',
              padding: '12px 16px',
              marginBottom: '20px',
              display: 'flex',
              flexDirection: 'column',
              gap: '6px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', color: '#b45309', fontWeight: 800, fontSize: '0.8125rem' }}>
              <span>⚠️</span>
              <span>Important Examination Rules:</span>
            </div>
            <ul style={{ margin: 0, paddingLeft: '20px', fontSize: '0.8125rem', color: 'var(--color-text-primary, #334155)', lineHeight: 1.5, display: 'flex', flexDirection: 'column', gap: '4px' }}>
              <li>
                <strong>Do not exit fullscreen:</strong> Do <u>not</u> press <strong>Esc</strong>, <strong>Alt+Tab</strong>, or <strong>F11</strong> during the examination.
              </li>
              <li>
                <strong>Screen Locked:</strong> If your screen becomes locked at any time, please <strong>raise your hand to inform the invigilator</strong>.
              </li>
            </ul>
          </div>

          {/* Empty Roster Warning */}
          {requireStudentPin && schoolRoster.length === 0 && (
            <div
              style={{
                background: 'rgba(239, 68, 68, 0.08)',
                border: '1.5px solid #ef4444',
                borderRadius: 'var(--radius-lg)',
                padding: '12px 16px',
                color: '#dc2626',
                margin: '16px 0 0 0',
                display: 'flex',
                alignItems: 'center',
                gap: '10px',
              }}
            >
              <span style={{ fontSize: '1.25rem' }}>⚠️</span>
              <div>
                <strong style={{ fontSize: '0.875rem' }}>Notice: School Student Roster is Empty</strong>
                <div style={{ fontSize: '0.8125rem', fontWeight: 500, color: 'var(--color-text-secondary)', marginTop: '2px' }}>
                  This examination requires a student PIN, but no roster entries were found in the database. Please notify your invigilator or teacher.
                </div>
              </div>
            </div>
          )}

          {/* Candidate Information Form */}
          <div className="student-candidate-name-box" style={{ margin: '16px 0', display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div>
              <label style={{ display: 'block', fontSize: '0.8125rem', fontWeight: 700, marginBottom: 4, color: 'var(--color-text-primary)' }}>
                Candidate Full Name: <span style={{ color: '#ef4444' }}>*</span>
              </label>
              <CandidateNameAutocomplete
                value={candidateName}
                onChange={(val) => {
                  setCandidateName(val);
                  if (lobbyError) setLobbyError(null);
                  // Auto-fill class and candidate number if exact matching roster student typed manually
                  const matched = selectableRoster.find(
                    (s) => s.name.trim().toLowerCase() === val.trim().toLowerCase()
                  );
                  if (matched) {
                    if (matched.class && (!isTeacherDummyStudentName(matched.name) || !candidateClass)) {
                      setCandidateClass(matched.class);
                      setIsCustomClass(false);
                    }
                    if (matched.candidateNumber) setCandidateNumber(matched.candidateNumber);
                  }
                }}
                onSelectCandidate={(student) => {
                  setCandidateName(student.name);
                  if (student.class) {
                    setCandidateClass(student.class);
                    setIsCustomClass(false);
                  }
                  if (student.candidateNumber) {
                    setCandidateNumber(student.candidateNumber);
                  }
                  if (lobbyError) setLobbyError(null);
                }}
                roster={selectableRoster}
                selectedClass={candidateClass}
                placeholder={requireStudentPin ? "Select or type your name..." : "e.g. Alex Johnson"}
                hasError={!!lobbyError && !candidateName.trim()}
              />
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
              <div>
                <label style={{ display: 'block', fontSize: '0.8125rem', fontWeight: 700, marginBottom: 4, color: 'var(--color-text-primary)' }}>
                  Class / Section / Set: <span style={{ color: '#ef4444' }}>*</span>
                </label>
                <select
                  value={isCustomClass ? '__custom__' : (candidateClass || '')}
                  onChange={(e) => {
                    const val = e.target.value;
                    if (val === '__custom__') {
                      setIsCustomClass(true);
                      setCandidateClass('');
                    } else {
                      setIsCustomClass(false);
                      setCandidateClass(val);
                    }
                    if (lobbyError) setLobbyError(null);
                  }}
                  style={{
                    width: '100%',
                    padding: '9px 12px',
                    borderRadius: 'var(--radius-md)',
                    border: '1.5px solid var(--color-border)',
                    background: 'var(--color-surface-sunken)',
                    color: 'var(--color-text-primary)',
                    fontSize: '0.8125rem',
                    fontWeight: 600,
                    outline: 'none',
                    boxSizing: 'border-box',
                    cursor: 'pointer',
                  }}
                >
                  <option value="" disabled>-- Select Class / Section --</option>
                  {selectableExamClasses.map((cls) => (
                    <option key={cls} value={cls}>
                      {cls}
                    </option>
                  ))}
                  <option value="__custom__">➕ Other / Custom Class...</option>
                </select>

                {isCustomClass && (
                  <input
                    type="text"
                    value={candidateClass}
                    onChange={(e) => {
                      setCandidateClass(e.target.value);
                      if (lobbyError) setLobbyError(null);
                    }}
                    placeholder="Enter custom class name (e.g. 10-D)..."
                    autoFocus
                    style={{
                      width: '100%',
                      marginTop: '6px',
                      padding: '8px 12px',
                      borderRadius: 'var(--radius-md)',
                      border: '1.5px solid var(--color-primary-400)',
                      background: 'var(--color-surface)',
                      color: 'var(--color-text-primary)',
                      fontSize: '0.8125rem',
                      fontWeight: 600,
                      outline: 'none',
                      boxSizing: 'border-box',
                    }}
                  />
                )}
              </div>

              <div>
                <label style={{ display: 'block', fontSize: '0.8125rem', fontWeight: 700, marginBottom: 4, color: 'var(--color-text-primary)' }}>
                  Candidate ID / Seat #:
                </label>
                <input
                  type="text"
                  value={candidateNumber}
                  onChange={(e) => setCandidateNumber(e.target.value)}
                  placeholder="e.g. 0042 or Seat 12"
                  style={{
                    width: '100%',
                    padding: '8px 12px',
                    borderRadius: 'var(--radius-md)',
                    border: '1.5px solid var(--color-border)',
                    background: 'var(--color-surface-sunken)',
                    color: 'var(--color-text-primary)',
                    fontSize: '0.8125rem',
                    fontWeight: 600,
                    outline: 'none',
                    boxSizing: 'border-box',
                  }}
                />
              </div>
            </div>

            {/* Optional 4-Digit Student PIN Verification Input (Enforced only when requireStudentPin is true) */}
            {requireStudentPin && (
              <div
                style={{
                  background: 'rgba(99, 102, 241, 0.08)',
                  border: studentPinError ? '1.5px solid #ef4444' : '1.5px solid rgba(99, 102, 241, 0.3)',
                  borderRadius: 'var(--radius-lg)',
                  padding: '12px 14px',
                }}
              >
                <label style={{ display: 'block', fontSize: '0.8125rem', fontWeight: 800, marginBottom: 6, color: 'var(--color-text-primary)' }}>
                  🛡️ 4-Digit Candidate Exam PIN: <span style={{ color: '#ef4444' }}>*</span>
                </label>
                <input
                  type="text"
                  inputMode="numeric"
                  name="candidate_session_seq"
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  data-lpignore="true"
                  data-1p-ignore="true"
                  data-form-type="other"
                  maxLength={4}
                  value={'•'.repeat(studentPinInput.length)}
                  onChange={(e) => {
                    const nextPin = applyMaskedPinInput(e.target.value, studentPinInput, 4)
                      .replace(/\D/g, '')
                      .slice(0, 4);
                    setStudentPinInput(nextPin);
                    if (studentPinError) setStudentPinError(null);
                  }}
                  placeholder="• • • •"
                  style={{
                    width: '100%',
                    maxWidth: '180px',
                    padding: '8px 12px',
                    borderRadius: 'var(--radius-md)',
                    border: '1.5px solid var(--color-border)',
                    background: 'var(--color-surface)',
                    color: 'var(--color-text-primary)',
                    fontSize: '1.25rem',
                    fontWeight: 800,
                    letterSpacing: '0.35em',
                    textAlign: 'center',
                    outline: 'none',
                    boxSizing: 'border-box',
                  }}
                />
                <p style={{ margin: '6px 0 0', fontSize: '0.75rem', color: 'var(--color-text-secondary)' }}>
                  Enter your unique 4-digit PIN issued by your teacher.
                </p>
                {studentPinError && (
                  <div style={{ color: '#ef4444', fontWeight: 700, fontSize: '0.8125rem', marginTop: '6px' }}>
                    {studentPinError}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Active Cloud Exam Draft Resume Prompt */}
          {detectedDraft && (
            <div
              className="animate-fade-in"
              style={{
                background: 'rgba(59, 130, 246, 0.1)',
                border: '1.5px solid #3b82f6',
                borderRadius: 'var(--radius-lg)',
                padding: '14px 18px',
                margin: '14px 0',
                textAlign: 'left',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <span style={{ fontSize: '1.75rem' }}>🔄</span>
                <div>
                  <strong style={{ fontSize: '0.9rem', color: '#60a5fa', display: 'block' }}>
                    Active In-Progress Session Detected
                  </strong>
                  <span style={{ fontSize: '0.78rem', color: 'var(--color-text-secondary)' }}>
                    Saved session found for <strong>{detectedDraft.studentName}</strong> ({Object.keys(detectedDraft.answers || {}).length} questions answered).
                  </span>
                </div>
              </div>
              <div style={{ display: 'flex', gap: '8px', marginTop: '10px', justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  className="sq-btn sq-btn-secondary"
                  style={{ fontSize: '0.8125rem', padding: '6px 12px' }}
                  onClick={() => setDetectedDraft(null)}
                >
                  Start Fresh Session
                </button>
                <button
                  type="button"
                  className="sq-btn sq-btn-primary"
                  style={{ fontSize: '0.8125rem', padding: '6px 14px', fontWeight: 800 }}
                  onClick={handleResumeDraft}
                >
                  ⏩ Resume Exam (Q#{detectedDraft.currentIndex + 1})
                </button>
              </div>
            </div>
          )}

          {/* Attempt Blocked Message */}
          {attemptBlockedMessage && (
            <div
              className="animate-fade-in"
              style={{
                background: 'rgba(239, 68, 68, 0.15)',
                border: '2px solid #ef4444',
                color: '#ef4444',
                borderRadius: 'var(--radius-md)',
                padding: '12px 16px',
                fontSize: '0.875rem',
                fontWeight: 800,
                margin: '12px 0',
                textAlign: 'left',
              }}
            >
              {attemptBlockedMessage}
            </div>
          )}

          {/* Lobby Validation Error Alert */}
          {lobbyError && (
            <div
              className="animate-fade-in"
              style={{
                background: 'rgba(239, 68, 68, 0.1)',
                border: '1px solid rgba(239, 68, 68, 0.3)',
                color: '#ef4444',
                borderRadius: 'var(--radius-md)',
                padding: '10px 14px',
                fontSize: '0.8125rem',
                fontWeight: 700,
                margin: '12px 0 6px',
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
              }}
            >
              <span>⚠️</span>
              <span>{lobbyError}</span>
            </div>
          )}

          {/* Mode Policy: Configurable for Practice Previews (Omitted for Formal Teacher Exams) */}
          {!isTeacherLocked && (
            <>
              {/* Practice Preview Mode Selector */}
              <div className="student-mode-toggle-box">
                <label className="student-mode-toggle">
                  <input
                    type="checkbox"
                    checked={isExamMode}
                    onChange={(e) => setIsExamMode(e.target.checked)}
                  />
                  <span><strong>Strict Timed Exam Mode</strong> (Enforces countdown timer & submit gate)</span>
                </label>

                <label className="student-mode-toggle" style={{ marginTop: 8 }}>
                  <input
                    type="checkbox"
                    checked={securityEnabled}
                    onChange={(e) => setSecurityEnabled(e.target.checked)}
                  />
                  <span><strong>🔒 Anti-Cheating Exam Browser Mode</strong> (Fullscreen lock & tab-switch alerts)</span>
                </label>

                {securityEnabled && (
                  <div style={{ marginLeft: 24, marginTop: 6, display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <label className="student-mode-toggle" style={{ fontSize: '0.8125rem' }}>
                      <input
                        type="checkbox"
                        checked={enableWatermark}
                        onChange={(e) => setEnableWatermark(e.target.checked)}
                      />
                      <span>💧 Candidate Dynamic Watermark</span>
                    </label>
                    <label className="student-mode-toggle" style={{ fontSize: '0.8125rem' }}>
                      <input
                        type="checkbox"
                        checked={enableMultiMonitorDetection}
                        onChange={(e) => setEnableMultiMonitorDetection(e.target.checked)}
                      />
                      <span>🖥️ Multi-Monitor Detection Shield</span>
                    </label>
                  </div>
                )}
              </div>

              {/* Quick Switch to Quizizz Game Mode Banner */}
              {onSwitchToGameMode && (
                <div
                  style={{
                    background: 'linear-gradient(135deg, rgba(139, 92, 246, 0.15), rgba(236, 72, 153, 0.15))',
                    border: '1.5px solid rgba(139, 92, 246, 0.4)',
                    borderRadius: 'var(--radius-lg)',
                    padding: '12px 16px',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '12px',
                    marginTop: '16px',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                    <span style={{ fontSize: '1.5rem' }}>🎮</span>
                    <div>
                      <strong style={{ fontSize: '0.875rem', color: 'var(--color-text-primary)', display: 'block' }}>
                        Prefer a gamified Quizizz challenge?
                      </strong>
                      <span style={{ fontSize: '0.75rem', color: 'var(--color-text-secondary)' }}>
                        Play with 4 colored cards, audio effects, power-ups, and streaks!
                      </span>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="sq-btn"
                    style={{
                      background: 'linear-gradient(135deg, #8b5cf6, #ec4899)',
                      color: '#ffffff',
                      fontWeight: 800,
                      fontSize: '0.8125rem',
                      padding: '8px 14px',
                      whiteSpace: 'nowrap',
                    }}
                    onClick={onSwitchToGameMode}
                  >
                    🎮 Switch to Quizizz Mode
                  </button>
                </div>
              )}
            </>
          )}

          <div className="student-lobby-actions">
            {onExit && (
              <button type="button" className="sq-btn sq-btn-secondary" onClick={onExit} disabled={isCheckingAttempt}>
                Exit
              </button>
            )}
            <button
              type="button"
              className="sq-btn sq-btn-primary sq-btn-large"
              onClick={handleStartExam}
              disabled={isCheckingAttempt}
            >
              {isCheckingAttempt ? '⏳ Verifying Credentials...' : '🚀 Begin Exam Now'}
            </button>
          </div>
        </div>
      </div>
    );
  }

  // ─── Final Score & Solutions Review Screen ─────────────────────────────────
  if (isSubmitted && (!isFinalSecurityLock || showFinalReceipt)) {
    // Defensive guard: an old persisted session (or a failed submit before the
    // fallback receipt was introduced) can mark the attempt submitted with no
    // submission object. Never dereference null on the receipt screen.
    if (!completedSubmission) {
      return (
        <div className="student-results-wrap animate-fade-in">
          <div className="student-results-card" style={{ maxWidth: '640px', margin: '0 auto', textAlign: 'center' }}>
            <div className="results-badge" style={{ background: '#0f172a', color: '#fff' }}>
              SUBMISSION RECORDED
            </div>
            <h1 className="results-title" style={{ marginTop: '8px' }}>
              Attempt Closed
            </h1>
            <p className="results-sub" style={{ color: 'var(--color-text-secondary)' }}>
              Your responses were preserved on this device, but a full receipt could not be rebuilt.
              Please notify the invigilator before closing this window.
            </p>
            <div
              style={{
                background: 'var(--color-surface-sunken, #f8fafc)',
                border: '1.5px solid var(--color-border, #e2e8f0)',
                borderRadius: '14px',
                padding: '16px 20px',
                margin: '20px 0',
                textAlign: 'left',
                fontWeight: 600,
              }}
            >
              <div>Candidate: {candidateName || 'Candidate'}</div>
              <div style={{ marginTop: 4 }}>Assessment: {title}</div>
              <div style={{ marginTop: 4 }}>Exam code: {resolvedQuizCode}</div>
            </div>
            {onExit && (
              <button type="button" className="sq-btn sq-btn-primary" onClick={onExit}>
                Exit Examination
              </button>
            )}
          </div>
        </div>
      );
    }

    // In Formal Exam Mode, do not show scores/solutions until released by teacher
    if (completedSubmission.status === 'submitted') {
      const durationMin = Math.floor((completedSubmission.durationSeconds || 0) / 60);
      const durationSec = (completedSubmission.durationSeconds || 0) % 60;
      return (
        <div className="student-results-wrap animate-fade-in">
          <div className="student-results-card" style={{ maxWidth: '680px', margin: '0 auto', textAlign: 'center' }}>
            {syncStatus === 'offline_failed' ? (
              <>
                <div
                  style={{
                    width: '72px',
                    height: '72px',
                    borderRadius: '50%',
                    background: 'rgba(239, 68, 68, 0.15)',
                    border: '2px solid rgba(239, 68, 68, 0.5)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    fontSize: '2.5rem',
                    margin: '0 auto 16px',
                  }}
                >
                  ⚠️
                </div>
                <div className="results-badge" style={{ background: '#dc2626', color: '#fff', letterSpacing: '0.05em' }}>
                  ⚠️ RESPONSES SAVED ON DEVICE — CLOUD SYNC PENDING
                </div>
                <h1 className="results-title" style={{ marginTop: '8px', color: '#ef4444' }}>
                  Responses Stored Locally — Pending Cloud Upload ⚠️
                </h1>
                <p className="results-sub" style={{ color: '#ef4444', fontWeight: 600 }}>
                  ⚠️ <strong>Do NOT close this window or laptop</strong> until cloud upload is confirmed by your invigilator!
                </p>
              </>
            ) : syncStatus === 'syncing' ? (
              <>
                <div
                  style={{
                    width: '72px',
                    height: '72px',
                    borderRadius: '50%',
                    background: 'rgba(59, 130, 246, 0.15)',
                    border: '2px solid rgba(59, 130, 246, 0.4)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    fontSize: '2.5rem',
                    margin: '0 auto 16px',
                  }}
                >
                  ⏳
                </div>
                <div className="results-badge" style={{ background: '#2563eb', color: '#fff' }}>
                  SYNCING WITH SERVER...
                </div>
                <h1 className="results-title" style={{ marginTop: '8px' }}>
                  Uploading Exam Responses... ⏳
                </h1>
                <p className="results-sub" style={{ color: 'var(--color-text-secondary)' }}>
                  {title} • Contacting Examiner Server
                </p>
              </>
            ) : (
              <>
                <div
                  style={{
                    width: '72px',
                    height: '72px',
                    borderRadius: '50%',
                    background: 'rgba(34, 197, 94, 0.15)',
                    border: '2px solid rgba(34, 197, 94, 0.4)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    fontSize: '2.5rem',
                    margin: '0 auto 16px',
                  }}
                >
                  🛡️
                </div>
                <div className="results-badge" style={{ background: '#16a34a', color: '#fff' }}>
                  EXAMINATION CONFIRMED
                </div>
                <h1 className="results-title" style={{ marginTop: '8px' }}>
                  Exam Submitted Successfully 🎉
                </h1>
                <p className="results-sub" style={{ color: 'var(--color-text-secondary)' }}>
                  {title} • Official Candidate Receipt
                </p>
              </>
            )}

            <div
              style={{
                background: 'var(--color-surface-sunken, #f8fafc)',
                border: '1.5px solid var(--color-border, #e2e8f0)',
                borderRadius: '14px',
                padding: '20px 24px',
                margin: '20px 0',
                textAlign: 'left',
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))',
                gap: '16px',
              }}
            >
              <div>
                <span style={{ fontSize: '0.75rem', color: 'var(--color-text-secondary, #64748b)', textTransform: 'uppercase', fontWeight: 700 }}>Candidate Name</span>
                <div style={{ fontWeight: 800, fontSize: '1.05rem', color: 'var(--color-text-primary, #0f172a)', marginTop: '2px' }}>{candidateName || 'Candidate'}</div>
              </div>
              {candidateNumber && (
                <div>
                  <span style={{ fontSize: '0.75rem', color: 'var(--color-text-secondary, #64748b)', textTransform: 'uppercase', fontWeight: 700 }}>Candidate / Seat #</span>
                  <div style={{ fontWeight: 800, fontSize: '1.05rem', color: 'var(--color-text-primary, #0f172a)', marginTop: '2px' }}>{candidateNumber}</div>
                </div>
              )}
              <div>
                <span style={{ fontSize: '0.75rem', color: 'var(--color-text-secondary, #64748b)', textTransform: 'uppercase', fontWeight: 700 }}>Class / Section</span>
                <div style={{ fontWeight: 800, fontSize: '1.05rem', color: 'var(--color-text-primary, #0f172a)', marginTop: '2px' }}>{candidateClass || 'General'}</div>
              </div>
              <div>
                <span style={{ fontSize: '0.75rem', color: 'var(--color-text-secondary, #64748b)', textTransform: 'uppercase', fontWeight: 700 }}>Time Submitted</span>
                <div style={{ fontWeight: 700, fontSize: '0.95rem', color: 'var(--color-text-primary, #0f172a)', marginTop: '2px' }}>
                  {new Date(completedSubmission.submittedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                </div>
              </div>
              <div>
                <span style={{ fontSize: '0.75rem', color: 'var(--color-text-secondary, #64748b)', textTransform: 'uppercase', fontWeight: 700 }}>Exam Duration</span>
                <div style={{ fontWeight: 700, fontSize: '0.95rem', color: 'var(--color-text-primary, #0f172a)', marginTop: '2px' }}>
                  {durationMin}m {durationSec}s
                </div>
              </div>
              <div>
                <span style={{ fontSize: '0.75rem', color: 'var(--color-text-secondary, #64748b)', textTransform: 'uppercase', fontWeight: 700 }}>Proctoring Status</span>
                <div style={{ fontWeight: 800, fontSize: '0.95rem', color: violations.length === 0 ? '#16a34a' : '#d97706', marginTop: '2px' }}>
                  {violations.length === 0 ? 'Clean (0 Strikes) ✅' : `${violations.length} Warning(s) Logged ⚠️`}
                </div>
              </div>
            </div>

            {/* Personal Access PIN Card — High-contrast security ticket */}
            {ENABLE_POST_SUBMIT_RESULT_PIN && completedSubmission.resultPin && (
              <div
                style={{
                  background: '#0f172a',
                  border: '2px solid #f59e0b',
                  borderRadius: '16px',
                  padding: '24px',
                  margin: '20px 0',
                  textAlign: 'center',
                  boxShadow: '0 10px 25px -5px rgba(0, 0, 0, 0.3), 0 0 20px rgba(245, 158, 11, 0.2)',
                  color: '#ffffff',
                }}
              >
                <div style={{ fontSize: '0.8125rem', color: '#fbbf24', textTransform: 'uppercase', fontWeight: 800, letterSpacing: '0.08em', marginBottom: '10px', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px' }}>
                  <span>🔐</span> YOUR PERSONAL ACCESS PIN
                </div>

                <div
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    background: 'rgba(245, 158, 11, 0.12)',
                    border: '2px dashed #f59e0b',
                    borderRadius: '12px',
                    padding: '8px 24px 8px 34px',
                    margin: '6px 0 14px',
                  }}
                >
                  <span
                    style={{
                      fontSize: '3.25rem',
                      fontWeight: 900,
                      fontFamily: 'monospace',
                      letterSpacing: '0.28em',
                      color: '#ffffff',
                      textShadow: '0 2px 14px rgba(245, 158, 11, 0.5)',
                      lineHeight: 1.1,
                    }}
                  >
                    {completedSubmission.resultPin}
                  </span>
                </div>

                <div style={{ marginBottom: '12px' }}>
                  <button
                    type="button"
                    onClick={() => {
                      if (completedSubmission?.resultPin) {
                        navigator.clipboard?.writeText(completedSubmission.resultPin);
                        setHasCopiedPin(true);
                        setTimeout(() => setHasCopiedPin(false), 2500);
                      }
                    }}
                    style={{
                      background: hasCopiedPin ? '#16a34a' : 'rgba(255, 255, 255, 0.12)',
                      border: '1px solid rgba(255, 255, 255, 0.25)',
                      color: '#ffffff',
                      padding: '6px 14px',
                      borderRadius: '8px',
                      fontSize: '0.8125rem',
                      fontWeight: 700,
                      cursor: 'pointer',
                      transition: 'all 0.2s ease',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '6px',
                    }}
                  >
                    {hasCopiedPin ? '✅ PIN Copied to Clipboard!' : '📋 Copy PIN'}
                  </button>
                </div>

                <div style={{ fontSize: '0.875rem', color: '#cbd5e1', lineHeight: '1.5', maxWidth: '520px', margin: '0 auto' }}>
                  ⚠️ <strong style={{ color: '#fbbf24' }}>Important:</strong> Please write down or screenshot this {completedSubmission.resultPin.length}-digit PIN. You will need it together with your name to view your marked paper and examiner notes when results are released.
                </div>
              </div>
            )}

            {/* Verified Cloud Sync vs Offline Pending Card */}
            {syncStatus === 'offline_failed' ? (
              <div
                style={{
                  background: 'rgba(239, 68, 68, 0.08)',
                  border: '2px solid #ef4444',
                  borderRadius: '14px',
                  padding: '20px',
                  margin: '20px 0',
                  textAlign: 'left',
                  boxShadow: '0 4px 20px rgba(239, 68, 68, 0.15)',
                }}
              >
                <div style={{ display: 'flex', gap: '12px', alignItems: 'center', marginBottom: '8px' }}>
                  <span style={{ fontSize: '1.75rem' }}>⚠️</span>
                  <div>
                    <h3 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 800, color: '#ef4444' }}>
                      Cloud Sync Pending — Responses Saved on Device
                    </h3>
                    <p style={{ margin: '4px 0 0', fontSize: '0.84rem', color: 'var(--color-text-secondary, #475569)' }}>
                      {syncErrorMessage || 'Could not upload to examiner cloud. Your responses are safely stored on this computer.'}
                    </p>
                  </div>
                </div>

                <div
                  style={{
                    background: 'rgba(255, 255, 255, 0.05)',
                    border: '1px solid rgba(239, 68, 68, 0.25)',
                    borderRadius: '10px',
                    padding: '12px 14px',
                    margin: '12px 0 16px',
                    fontSize: '0.8125rem',
                    color: 'var(--color-text-primary, #0f172a)',
                    lineHeight: '1.5',
                  }}
                >
                  🛡️ <strong>Air-Gapped Emergency Hand-In:</strong> Your answers are sealed with <strong>AES-256-GCM encryption</strong>. Hand the downloaded <code>.exam</code> file to your invigilator via USB or device file transfer, or click <strong>Retry Cloud Sync</strong> when Wi-Fi reconnects.
                </div>

                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px' }}>
                  <button
                    type="button"
                    onClick={() => {
                      if (completedSubmission) exportSubmissionToFile(completedSubmission);
                    }}
                    style={{
                      background: '#10b981',
                      border: 'none',
                      color: '#ffffff',
                      padding: '10px 18px',
                      borderRadius: '8px',
                      fontSize: '0.875rem',
                      fontWeight: 700,
                      cursor: 'pointer',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '6px',
                      boxShadow: '0 2px 8px rgba(16, 185, 129, 0.3)',
                    }}
                  >
                    📥 Download Emergency Backup (.exam)
                  </button>

                  <button
                    type="button"
                    onClick={handleRetryCloudSync}
                    disabled={isRetryingSync}
                    style={{
                      background: '#3b82f6',
                      border: 'none',
                      color: '#ffffff',
                      padding: '10px 18px',
                      borderRadius: '8px',
                      fontSize: '0.875rem',
                      fontWeight: 700,
                      cursor: isRetryingSync ? 'not-allowed' : 'pointer',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '6px',
                      boxShadow: '0 2px 8px rgba(59, 130, 246, 0.3)',
                    }}
                  >
                    {isRetryingSync ? '⏳ Syncing...' : '🔄 Retry Cloud Sync'}
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      if (completedSubmission) {
                        const token = exportSubmissionToken(completedSubmission);
                        navigator.clipboard?.writeText(token);
                        setHasCopiedToken(true);
                        setTimeout(() => setHasCopiedToken(false), 2500);
                      }
                    }}
                    style={{
                      background: hasCopiedToken ? '#16a34a' : 'rgba(255, 255, 255, 0.1)',
                      border: '1px solid rgba(255, 255, 255, 0.2)',
                      color: 'var(--color-text-primary, #ffffff)',
                      padding: '10px 16px',
                      borderRadius: '8px',
                      fontSize: '0.875rem',
                      fontWeight: 700,
                      cursor: 'pointer',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '6px',
                    }}
                  >
                    {hasCopiedToken ? '✅ Token Copied!' : '📋 Copy Token String'}
                  </button>
                </div>
              </div>
            ) : (
              <div
                style={{
                  background: 'rgba(37, 99, 235, 0.07)',
                  border: '1.5px solid rgba(37, 99, 235, 0.25)',
                  borderRadius: '14px',
                  padding: '18px 20px',
                  margin: '20px 0',
                  textAlign: 'left',
                  display: 'flex',
                  gap: '14px',
                  alignItems: 'flex-start',
                }}
              >
                <span style={{ fontSize: '1.75rem', lineHeight: 1 }}>✅</span>
                <div style={{ fontSize: '0.875rem', lineHeight: '1.6', color: 'var(--color-text-primary, #0f172a)' }}>
                  <strong style={{ fontSize: '0.95rem', display: 'block', marginBottom: '4px', color: 'var(--color-text-primary, #1e3a8a)' }}>
                    Examiner Delivery Verified
                  </strong>
                  <span style={{ color: 'var(--color-text-secondary, #334155)', display: 'block', marginBottom: '10px' }}>
                    Your responses have been securely recorded and synced to the examiner's database. In accordance with formal exam standards, marks, model solutions, and Cambridge advice will be released after teacher review.
                  </span>
                  <div
                    style={{
                      background: 'rgba(37, 99, 235, 0.1)',
                      border: '1px solid rgba(37, 99, 235, 0.2)',
                      borderRadius: '8px',
                      padding: '8px 12px',
                      color: '#1d4ed8',
                      fontWeight: 700,
                      fontSize: '0.8125rem',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '8px',
                    }}
                  >
                    <span>🔑</span>
                    <span>
                      When results are published, enter Exam Code <strong>({resolvedQuizCode || testIdOrCode || 'EXAM'})</strong> on the portal to view your marked paper and download your official PDF report.
                    </span>
                  </div>
                </div>
              </div>
            )}

            {/* 🔐 Examiner / Invigilator Security Options Card */}
            <div
              className="sq-teacher-action-card"
              style={{
                background: 'var(--color-surface-sunken, #f8fafc)',
                border: '1.5px dashed var(--color-border, #cbd5e1)',
                borderRadius: '14px',
                padding: '16px 20px',
                margin: '20px 0',
                textAlign: 'left',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px', marginBottom: '10px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span style={{ fontSize: '1.25rem' }}>🔐</span>
                  <div>
                    <h4 style={{ margin: 0, fontSize: '0.95rem', fontWeight: 800, color: 'var(--color-text-primary, #0f172a)' }}>
                      Invigilator & Examiner Options
                    </h4>
                    <span style={{ fontSize: '0.75rem', color: 'var(--color-text-secondary, #64748b)' }}>
                      Teacher PIN authorization required for exam overrides
                    </span>
                  </div>
                </div>
                <span
                  style={{
                    fontSize: '0.7rem',
                    fontWeight: 800,
                    textTransform: 'uppercase',
                    letterSpacing: '0.05em',
                    padding: '3px 8px',
                    borderRadius: '6px',
                    background: syncStatus === 'synced' ? 'rgba(34, 197, 94, 0.15)' : 'rgba(239, 68, 68, 0.15)',
                    color: syncStatus === 'synced' ? '#16a34a' : '#ef4444',
                    border: `1px solid ${syncStatus === 'synced' ? 'rgba(34, 197, 94, 0.3)' : 'rgba(239, 68, 68, 0.3)'}`,
                  }}
                >
                  Cloud Status: {syncStatus.toUpperCase()}
                </span>
              </div>

              <p style={{ margin: '0 0 12px', fontSize: '0.8125rem', color: 'var(--color-text-secondary, #475569)', lineHeight: 1.4 }}>
                If this submission is missing on the teacher dashboard, or if the student submitted accidentally with remaining time, the invigilator can authorize an emergency action below:
              </p>

              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px' }}>
                <button
                  type="button"
                  onClick={() => handleOpenTeacherActionModal('resubmit')}
                  className="sq-btn sq-teacher-action-btn"
                  style={{
                    background: '#2563eb',
                    color: '#ffffff',
                    padding: '8px 16px',
                    borderRadius: '8px',
                    fontSize: '0.8125rem',
                    fontWeight: 700,
                    cursor: 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '6px',
                    border: 'none',
                    boxShadow: '0 2px 6px rgba(37, 99, 235, 0.25)',
                  }}
                >
                  <span>🔄</span> Force Re-Submit to Server (PIN)
                </button>

                <button
                  type="button"
                  onClick={() => handleOpenTeacherActionModal('unlock')}
                  className="sq-btn sq-teacher-action-btn"
                  style={{
                    background: 'transparent',
                    color: '#d97706',
                    border: '1.5px solid #d97706',
                    padding: '8px 16px',
                    borderRadius: '8px',
                    fontSize: '0.8125rem',
                    fontWeight: 700,
                    cursor: 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '6px',
                  }}
                >
                  <span>🔓</span> Unlock Exam & Resume Session (PIN)
                </button>
              </div>
            </div>

            {/* 🔐 Teacher Emergency Action PIN Modal */}
            {showTeacherActionModal && (
              <div
                className="sq-teacher-modal-overlay"
                style={{
                  position: 'fixed',
                  inset: 0,
                  zIndex: 99999,
                  background: 'rgba(15, 23, 42, 0.85)',
                  backdropFilter: 'blur(8px)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  padding: '16px',
                }}
                {...teacherActionModalDismiss}
              >
                <div
                  className="sq-teacher-modal animate-scale-in"
                  style={{
                    background: 'var(--color-surface, #1e293b)',
                    border: '1.5px solid var(--color-border, rgba(255, 255, 255, 0.15))',
                    borderRadius: '20px',
                    maxWidth: '480px',
                    width: '100%',
                    padding: '24px',
                    boxShadow: '0 25px 50px -12px rgba(0, 0, 0, 0.5)',
                    textAlign: 'center',
                    color: 'var(--color-text-primary, #ffffff)',
                  }}
                  onClick={(e) => e.stopPropagation()}
                >
                  <div style={{ fontSize: '2.5rem', marginBottom: '8px' }}>
                    {teacherActionType === 'resubmit' ? '🔄' : '🔓'}
                  </div>
                  <h3 style={{ fontSize: '1.25rem', fontWeight: 800, margin: '0 0 6px' }}>
                    {teacherActionType === 'resubmit'
                      ? 'Force Re-Submit to Server'
                      : 'Unlock Exam & Resume Session'}
                  </h3>
                  <p style={{ fontSize: '0.8125rem', color: 'var(--color-text-secondary, #94a3b8)', margin: '0 0 16px', lineHeight: 1.5 }}>
                    {teacherActionType === 'resubmit'
                      ? 'This will immediately force a 5-attempt upload to the examiner database with real-time handshake verification. Enter the Teacher / Invigilator PIN to authorize.'
                      : '⚠️ Warning: This will re-open the examination for the candidate with all saved answers preserved, allowing them to continue answering. Enter the Teacher / Invigilator PIN to authorize.'}
                  </p>

                  {teacherActionSuccess ? (
                    <div
                      style={{
                        background: 'rgba(34, 197, 94, 0.12)',
                        border: '1.5px solid #16a34a',
                        borderRadius: '12px',
                        padding: '16px',
                        margin: '16px 0',
                        textAlign: 'center',
                      }}
                    >
                      <div style={{ fontSize: '1.5rem', marginBottom: '4px' }}>🎉</div>
                      <div style={{ fontWeight: 800, color: '#4ade80', fontSize: '0.95rem' }}>
                        {teacherActionSuccess}
                      </div>
                      <button
                        type="button"
                        className="sq-btn sq-btn-primary"
                        style={{ marginTop: '14px', padding: '8px 20px', fontSize: '0.85rem' }}
                        onClick={() => setShowTeacherActionModal(false)}
                      >
                        Done
                      </button>
                    </div>
                  ) : (
                    <div role="region" aria-label="Invigilator Authorization">
                      <div style={{ marginBottom: '16px' }}>
                        <label
                          style={{
                            display: 'block',
                            fontSize: '0.75rem',
                            fontWeight: 700,
                            textTransform: 'uppercase',
                            color: 'var(--color-text-secondary, #94a3b8)',
                            marginBottom: '8px',
                            letterSpacing: '0.05em',
                          }}
                        >
                          Enter Invigilator / Teacher PIN
                        </label>
                        <input
                          type="text"
                          name="examiner_action_token"
                          autoComplete="off"
                          autoCorrect="off"
                          autoCapitalize="off"
                          spellCheck={false}
                          data-lpignore="true"
                          data-1p-ignore="true"
                          data-form-type="other"
                          autoFocus
                          disabled={isTeacherActionRunning}
                          value={'•'.repeat(teacherActionPin.length)}
                          onChange={(e) => {
                            setTeacherActionPin(applyMaskedPinInput(e.target.value, teacherActionPin, 20));
                            if (teacherActionError) setTeacherActionError(null);
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              handleTeacherAuthorizeAction();
                            }
                          }}
                          placeholder="••••"
                          style={{
                            width: '100%',
                            maxWidth: '200px',
                            padding: '10px 14px',
                            borderRadius: '10px',
                            border: '1.5px solid var(--color-border, rgba(255, 255, 255, 0.2))',
                            background: 'rgba(0, 0, 0, 0.25)',
                            color: '#ffffff',
                            fontSize: '1.5rem',
                            fontWeight: 800,
                            letterSpacing: '0.3em',
                            textAlign: 'center',
                            outline: 'none',
                          }}
                        />
                      </div>

                      {teacherActionProgressText && (
                        <div
                          style={{
                            color: '#60a5fa',
                            fontSize: '0.8125rem',
                            fontWeight: 700,
                            margin: '8px 0',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            gap: '6px',
                          }}
                        >
                          <span className="sq-sync-pulse">⏳</span>
                          <span>{teacherActionProgressText}</span>
                        </div>
                      )}

                      {teacherActionError && (
                        <div
                          style={{
                            color: '#ef4444',
                            background: 'rgba(239, 68, 68, 0.1)',
                            border: '1px solid rgba(239, 68, 68, 0.3)',
                            borderRadius: '8px',
                            padding: '8px 12px',
                            fontSize: '0.8125rem',
                            fontWeight: 700,
                            margin: '10px 0',
                            textAlign: 'left',
                          }}
                        >
                          {teacherActionError}
                        </div>
                      )}

                      {/* Fallback download actions if upload persistent failure occurs */}
                      {teacherActionType === 'resubmit' && teacherActionError && completedSubmission && (
                        <div
                          style={{
                            background: 'rgba(255, 255, 255, 0.05)',
                            borderRadius: '10px',
                            padding: '12px',
                            margin: '12px 0',
                            textAlign: 'left',
                          }}
                        >
                          <div style={{ fontSize: '0.75rem', color: '#94a3b8', marginBottom: '8px', fontWeight: 600 }}>
                            Emergency Manual Backups (Hand to Teacher):
                          </div>
                          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                            <button
                              type="button"
                              onClick={() => exportSubmissionToFile(completedSubmission)}
                              style={{
                                background: '#10b981',
                                color: '#fff',
                                border: 'none',
                                borderRadius: '6px',
                                padding: '6px 12px',
                                fontSize: '0.75rem',
                                fontWeight: 700,
                                cursor: 'pointer',
                              }}
                            >
                              📥 Download .exam
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                const token = exportSubmissionToken(completedSubmission);
                                navigator.clipboard?.writeText(token);
                                setHasCopiedToken(true);
                                setTimeout(() => setHasCopiedToken(false), 2000);
                              }}
                              style={{
                                background: 'rgba(255, 255, 255, 0.1)',
                                color: '#fff',
                                border: '1px solid rgba(255, 255, 255, 0.2)',
                                borderRadius: '6px',
                                padding: '6px 12px',
                                fontSize: '0.75rem',
                                fontWeight: 700,
                                cursor: 'pointer',
                              }}
                            >
                              {hasCopiedToken ? '✅ Token Copied!' : '📋 Copy Token'}
                            </button>
                          </div>
                        </div>
                      )}

                      <div style={{ display: 'flex', justifyContent: 'center', gap: '10px', marginTop: '16px' }}>
                        <button
                          type="button"
                          disabled={isTeacherActionRunning}
                          onClick={() => {
                            setShowTeacherActionModal(false);
                            setTeacherActionPin('');
                            setTeacherActionError(null);
                          }}
                          className="sq-btn sq-btn-secondary"
                          style={{ padding: '8px 18px', fontSize: '0.85rem' }}
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          onClick={() => handleTeacherAuthorizeAction()}
                          disabled={isTeacherActionRunning || !teacherActionPin.trim()}
                          className="sq-btn sq-btn-primary"
                          style={{
                            padding: '8px 20px',
                            fontSize: '0.85rem',
                            fontWeight: 800,
                            background: teacherActionType === 'unlock' ? '#d97706' : '#2563eb',
                          }}
                        >
                          {isTeacherActionRunning
                            ? '⏳ Verifying...'
                            : teacherActionType === 'resubmit'
                              ? '🚀 Authorize Re-Submit'
                              : '🔓 Authorize Exam Unlock'}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            )}

            <div style={{ display: 'flex', justifyContent: 'center', gap: '12px', marginTop: '24px' }}>
              {onExit && (
                <button
                  type="button"
                  className="sq-btn sq-btn-primary"
                  style={{
                    padding: '12px 32px',
                    fontSize: '1rem',
                    fontWeight: 700,
                    borderRadius: '10px',
                  }}
                  onClick={onExit}
                >
                  ← Return to Portal
                </button>
              )}
            </div>
          </div>
        </div>
      );
    }

    const results = calculateResults();
    return (
      <div className="student-results-wrap animate-fade-in">
        <div className="student-results-card">
          <div className="results-badge">ASSESSMENT COMPLETED</div>
          <h1 className="results-title">Great Job! Assessment Submitted 🎉</h1>
          <p className="results-sub">{title} • Candidate Performance Summary</p>

          {syncStatus === 'offline_failed' && (
            <div
              style={{
                background: 'rgba(239, 68, 68, 0.08)',
                border: '2px solid #ef4444',
                borderRadius: '14px',
                padding: '16px 20px',
                margin: '16px 0',
                textAlign: 'left',
              }}
            >
              <strong style={{ color: '#ef4444', display: 'block', marginBottom: '4px' }}>
                ⚠️ Cloud Sync Pending — Responses Saved Locally
              </strong>
              <p style={{ margin: '0 0 12px', fontSize: '0.84rem', color: 'var(--color-text-secondary, #475569)' }}>
                {syncErrorMessage || 'Could not upload to examiner cloud. Your responses are safely stored on this device.'}
              </p>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px' }}>
                <button
                  type="button"
                  onClick={handleRetryCloudSync}
                  disabled={isRetryingSync}
                  style={{
                    background: '#3b82f6',
                    border: 'none',
                    color: '#ffffff',
                    padding: '8px 16px',
                    borderRadius: '8px',
                    fontSize: '0.85rem',
                    fontWeight: 700,
                    cursor: isRetryingSync ? 'not-allowed' : 'pointer',
                  }}
                >
                  {isRetryingSync ? '⏳ Syncing...' : '🔄 Retry Cloud Sync'}
                </button>
                <button
                  type="button"
                  onClick={() => exportSubmissionToFile(completedSubmission)}
                  style={{
                    background: '#10b981',
                    border: 'none',
                    color: '#ffffff',
                    padding: '8px 16px',
                    borderRadius: '8px',
                    fontSize: '0.85rem',
                    fontWeight: 700,
                    cursor: 'pointer',
                  }}
                >
                  📥 Download Backup (.exam)
                </button>
              </div>
            </div>
          )}

          <div className="results-score-row">
            <div className="results-score-circle">
              <span className="results-score-num">{results.percentage}%</span>
              <span className="results-score-label">{results.mcqEarned} / {results.mcqTotal} Marks</span>
            </div>

            <div className="results-stats-panel">
              <div className="stat-row">
                <span>Total Questions / Parts:</span>
                <strong>{quizStats.totalItems}</strong>
              </div>
              <div className="stat-row">
                <span>Questions Attempted:</span>
                <strong>{quizStats.answeredItems} of {quizStats.totalItems}</strong>
              </div>
              <div className="stat-row">
                <span>Integrity Violations:</span>
                <strong className={violations.length > 0 ? 'text-danger' : 'text-success'}>
                  {violations.length} {violations.length === 0 ? '(Clean session ✅)' : 'logged ⚠️'}
                </strong>
              </div>
            </div>
          </div>

          {/* Syllabus Mastery Analysis */}
          <div className="results-topics-box">
            <h3 className="results-section-heading">📊 Topic-by-Topic Mastery Breakdown</h3>
            <div className="topics-bars-list">
              {Object.entries(results.topicStats).map(([topic, stat]) => {
                const pct = stat.total > 0 ? Math.round((stat.earned / stat.total) * 100) : 100;
                return (
                  <div key={topic} className="topic-bar-item">
                    <div className="topic-bar-header">
                      <span>{topic}</span>
                      <span>{stat.earned}/{stat.total} marks ({pct}%)</span>
                    </div>
                    <div className="topic-progress-track">
                      <div className="topic-progress-fill" style={{ width: `${pct}%` }} />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Security & Proctoring Log if violations occurred */}
          {violations.length > 0 && (
            <div className="proctoring-log-box">
              <h3 className="proctoring-log-title">⚠️ Proctoring & Security Audit Trail ({violations.length})</h3>
              <div className="proctoring-list">
                {violations.map((v, i) => (
                  <div key={i} className="proctoring-item">
                    <span className="proctoring-time">{formatProctorTimestamp(v.timestamp)}</span>
                    <span className="proctoring-detail">{v.detail}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Solutions & Detailed Diagnostic Walkthrough (only if enabled by examiner) */}
          {(allowStudentScriptDownload || (!isExamMode && showInstantSolutions)) && (
            <div className="results-solutions-box">
              <h3 className="results-section-heading">🔑 Question-by-Question Marking & AI Examiner Review</h3>
              <div className="solutions-list">
                {questions.map((q, idx) => {
                  const qRes = results.questionResults.find((r) => r.questionNumber === idx + 1);
                  const earnedM = qRes?.earnedMarks ?? (answers[idx] !== undefined ? q.marks || 1 : 0);
                  const maxM = q.marks || 1;
                  const isFullCredit = earnedM === maxM;

                  return (
                    <div key={idx} className="solution-item-card">
                      <div className="sol-card-header">
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                          <strong>Question {idx + 1}</strong>
                          {qRes?.gradingMethod && (
                            <span className="sq-grading-method-tag">
                              {qRes.gradingMethod === 'mcq'
                                ? '🔘 MCQ'
                                : qRes.gradingMethod === 'deterministic'
                                  ? '⚡ Fast-Match'
                                  : '🤖 AI Examiner'}
                            </span>
                          )}
                        </div>
                        <span
                          className="sq-score-badge"
                          style={{
                            background: isFullCredit ? 'rgba(34, 197, 94, 0.15)' : earnedM > 0 ? 'rgba(234, 179, 8, 0.15)' : 'rgba(239, 68, 68, 0.15)',
                            color: isFullCredit ? '#22c55e' : earnedM > 0 ? '#eab308' : '#ef4444',
                            fontWeight: 800,
                            padding: '4px 10px',
                            borderRadius: '999px',
                            fontSize: '0.8125rem',
                          }}
                        >
                          {isFullCredit ? '✓ ' : earnedM > 0 ? '⚠️ ' : '✗ '}
                          {earnedM} / {maxM} Mark{maxM !== 1 ? 's' : ''}
                        </span>
                      </div>

                      <div className="sol-stem">
                        <ExamMathText content={cleanQuestionStem(q.question_text || '', q.options)} />
                      </div>

                      {/* Question Diagram(s) / SVG if present */}
                      {(() => {
                        const reviewStemUrls = resolveQuestionImageUrlsExcludingStandaloneSvg(q);
                        if (q.svg_content && reviewStemUrls.length === 0) {
                          return (
                            <div className="sol-diagram-wrap" style={{ margin: '12px 0', textAlign: 'center' }}>
                              <div
                                className="exam-svg-wrap"
                                style={{ margin: '0 auto', maxWidth: '600px' }}
                                dangerouslySetInnerHTML={{ __html: q.svg_content }}
                              />
                            </div>
                          );
                        }
                        if (reviewStemUrls.length === 0) return null;
                        return (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', margin: '12px 0' }}>
                            {reviewStemUrls.map((dUrl, dIdx) => (
                              <div key={dIdx} className="sol-diagram-wrap" style={{ textAlign: 'center' }}>
                                <img
                                  src={dUrl}
                                  alt={`Diagram ${dIdx + 1} for Question ${idx + 1}`}
                                  loading="lazy"
                                  decoding="async"
                                  draggable={false}
                                  onContextMenu={(e) => { if (securityEnabled) e.preventDefault(); }}
                                  style={{
                                    maxWidth: '100%',
                                    maxHeight: '340px',
                                    borderRadius: 'var(--radius-md)',
                                    border: '1px solid var(--color-border)',
                                    cursor: 'zoom-in',
                                    background: '#ffffff',
                                    userSelect: 'none',
                                  }}
                                  onClick={() => setZoomedImage(dUrl)}
                                  title="Click to zoom diagram"
                                />
                                {reviewStemUrls.length > 1 && (
                                  <div className="sq-q-diagram-figure-label">Figure {dIdx + 1}</div>
                                )}
                              </div>
                            ))}
                          </div>
                        );
                      })()}

                      {/* Visual MC Options Breakdown if choices carry diagrams */}
                      {q.options && q.options.length > 0 && hasAnyOptionDiagrams(q, q.options) && (
                        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '10px', margin: '12px 0' }}>
                          {q.options.map((optText, oIdx) => {
                            const optImgUrl = resolveOptionDiagramUrl(q, oIdx, optText);
                            const letter = String.fromCharCode(65 + oIdx);
                            const cleaned = cleanOptionText(stripInlineMarkdownImage(optText), oIdx);
                            return (
                              <div
                                key={oIdx}
                                style={{
                                  padding: '8px 10px',
                                  borderRadius: 'var(--radius-md)',
                                  border: '1px solid var(--color-border)',
                                  background: 'var(--color-surface-sunken)',
                                  display: 'flex',
                                  flexDirection: 'column',
                                  gap: '6px',
                                }}
                              >
                                <div style={{ fontSize: '0.8125rem', fontWeight: 700, display: 'flex', alignItems: 'center', gap: 6 }}>
                                  <span>{letter}.</span>
                                  {cleaned && <ExamMathText content={cleaned} />}
                                </div>
                                {optImgUrl && (
                                  <img
                                    src={optImgUrl}
                                    alt={`Option ${letter} diagram`}
                                    loading="lazy"
                                    decoding="async"
                                    draggable={false}
                                    onClick={() => setZoomedImage(optImgUrl)}
                                    style={{
                                      maxWidth: '100%',
                                      maxHeight: '140px',
                                      objectFit: 'contain',
                                      background: '#ffffff',
                                      borderRadius: '4px',
                                      cursor: 'zoom-in',
                                    }}
                                  />
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}

                      {/* Sub-Questions Results Breakdown if present */}
                      {qRes?.subQuestionResults && qRes.subQuestionResults.length > 0 && (
                        <div className="sol-sub-results-list" style={{ margin: '12px 0', display: 'flex', flexDirection: 'column', gap: '10px' }}>
                          {qRes.subQuestionResults.map((sub, sIdx) => {
                            const subQ = q.sub_questions?.[sIdx];
                            return (
                              <div
                                key={sIdx}
                                style={{
                                  background: 'var(--color-surface-sunken)',
                                  padding: '12px 16px',
                                  borderRadius: 'var(--radius-md)',
                                  border: '1px solid var(--color-border)',
                                }}
                              >
                                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 6 }}>
                                  <strong>Part ({sub.subId})</strong>
                                  <span style={{ color: sub.isCorrect ? '#22c55e' : '#ef4444', fontWeight: 700, fontSize: '0.8125rem' }}>
                                    {sub.earnedMarks} / {sub.maxMarks} mark{sub.maxMarks !== 1 ? 's' : ''}
                                  </span>
                                </div>

                                {/* Sub Question Prompt & Table if present */}
                                {subQ?.question_text && (
                                  <div style={{ fontSize: '0.875rem', marginBottom: 8, color: 'var(--color-text-primary)' }}>
                                    <ExamMathText content={subQ.question_text} />
                                  </div>
                                )}

                                {/* Sub Question Diagram(s) / SVG if present */}
                                {(() => {
                                  const subReviewUrls = resolveQuestionImageUrlsExcludingStandaloneSvg(subQ);
                                  if (subQ?.svg_content && subReviewUrls.length === 0) {
                                    return (
                                      <div style={{ margin: '8px 0', textAlign: 'center' }}>
                                        <div
                                          className="exam-svg-wrap"
                                          style={{ margin: '0 auto', maxWidth: '540px' }}
                                          dangerouslySetInnerHTML={{ __html: subQ.svg_content }}
                                        />
                                      </div>
                                    );
                                  }
                                  if (subReviewUrls.length === 0) return null;
                                  return (
                                    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', margin: '8px 0', textAlign: 'center' }}>
                                      {subReviewUrls.map((sUrl, sImgIdx) => (
                                        <div key={sImgIdx}>
                                          <img
                                            src={sUrl}
                                            alt={`Diagram ${sImgIdx + 1} for Part (${sub.subId})`}
                                            loading="lazy"
                                            decoding="async"
                                            draggable={false}
                                            onContextMenu={(e) => { if (securityEnabled) e.preventDefault(); }}
                                            style={{
                                              maxWidth: '100%',
                                              maxHeight: '260px',
                                              borderRadius: 'var(--radius-md)',
                                              border: '1px solid var(--color-border)',
                                              cursor: 'zoom-in',
                                              background: '#ffffff',
                                              userSelect: 'none',
                                            }}
                                            onClick={() => setZoomedImage(sUrl)}
                                            title="Click to zoom diagram"
                                          />
                                        </div>
                                      ))}
                                    </div>
                                  );
                                })()}

                                <div style={{ fontSize: '0.8125rem', color: 'var(--color-text-secondary)', marginBottom: sub.feedback ? 4 : 0 }}>
                                  Your Answer:{' '}
                                  <strong style={{ color: 'var(--color-text-primary)' }}>
                                    <ExamMathText content={String(sub.studentAnswer || '(blank)')} />
                                  </strong>
                                </div>
                                {sub.feedback && (
                                  <div style={{ fontSize: '0.75rem', color: sub.isCorrect ? '#22c55e' : 'var(--color-text-secondary)', marginTop: 2 }}>
                                    <ExamMathText content={sub.feedback} />
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}

                      {/* Point-by-Point Criteria Breakdown */}
                      {qRes?.criteriaBreakdown && qRes.criteriaBreakdown.length > 0 && (
                        <div className="sol-criteria-box" style={{ margin: '12px 0' }}>
                          <strong style={{ fontSize: '0.8125rem', color: 'var(--color-text-secondary)', display: 'block', marginBottom: 6 }}>
                            📋 Mark Scheme Criteria Breakdown:
                          </strong>
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                            {qRes.criteriaBreakdown.map((crit, cIdx) => (
                              <div
                                key={cIdx}
                                style={{
                                  display: 'flex',
                                  alignItems: 'flex-start',
                                  gap: '8px',
                                  fontSize: '0.8125rem',
                                  color: crit.achieved ? '#22c55e' : 'var(--color-text-secondary)',
                                  background: crit.achieved ? 'rgba(34, 197, 94, 0.08)' : 'rgba(239, 68, 68, 0.08)',
                                  padding: '6px 10px',
                                  borderRadius: 'var(--radius-sm)',
                                  border: `1px solid ${crit.achieved ? 'rgba(34, 197, 94, 0.2)' : 'rgba(239, 68, 68, 0.2)'}`,
                                }}
                              >
                                <span style={{ fontWeight: 800 }}>{crit.achieved ? '✓' : '✗'}</span>
                                <div style={{ flex: 1 }}>
                                  <div>
                                    <ExamMathText content={crit.point} />
                                  </div>
                                  {crit.examinerNote && (
                                    <div style={{ fontSize: '0.75rem', opacity: 0.85, marginTop: 2, fontStyle: 'italic' }}>
                                      <ExamMathText content={`Note: ${crit.examinerNote}`} />
                                    </div>
                                  )}
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                      {/* AI Feedback & Missing Keypoints */}
                      {qRes?.aiFeedback && (
                        <div
                          className="sol-ai-feedback"
                          style={{
                            background: 'linear-gradient(135deg, rgba(139, 92, 246, 0.12), rgba(59, 130, 246, 0.12))',
                            border: '1px solid rgba(139, 92, 246, 0.35)',
                            borderRadius: 'var(--radius-md)',
                            padding: '10px 14px',
                            margin: '10px 0',
                            fontSize: '0.8125rem',
                          }}
                        >
                          <strong style={{ color: '#a78bfa', display: 'block', marginBottom: 4 }}>💡 Examiner Feedback:</strong>
                          <div style={{ margin: 0, color: 'var(--color-text-primary)' }}>
                            <ExamMathText content={qRes.aiFeedback} />
                          </div>
                        </div>
                      )}

                      {/* Official Cambridge Mark Scheme Structured Breakdown */}
                      <div className="sol-points" style={{ marginTop: '12px' }}>
                        <strong style={{ display: 'block', marginBottom: '6px', color: 'var(--color-text-primary)' }}>
                          Official Model Answer & Mark Scheme:
                        </strong>
                        {renderStructuredModelAnswer(q.mark_scheme)}
                      </div>

                      {q.mark_scheme?.guidance && q.mark_scheme.guidance.length > 0 && (
                        <div className="sol-guidance" style={{ marginTop: 8 }}>
                          💡 <strong>Examiner Guidance:</strong> <ExamMathText content={q.mark_scheme.guidance.join('; ')} />
                        </div>
                      )}
                      {q.mark_scheme?.common_misconceptions && q.mark_scheme.common_misconceptions.length > 0 && (
                        <div className="sol-traps" style={{ marginTop: 6 }}>
                          ⚠️ <strong>Common Pitfall:</strong> <ExamMathText content={q.mark_scheme.common_misconceptions.join('; ')} />
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          <div className="results-footer-actions" style={{ display: 'flex', gap: '12px', justifyContent: 'center', marginTop: '24px', flexWrap: 'wrap' }}>
            <button
              className="sq-btn"
              style={{
                background: 'linear-gradient(135deg, #7c3aed, #6d28d9)',
                color: '#ffffff',
                fontWeight: 800,
                padding: '12px 24px',
                borderRadius: '10px',
                border: 'none',
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                fontSize: '0.9375rem',
                boxShadow: '0 4px 12px rgba(124, 58, 237, 0.3)',
              }}
              onClick={() => {
                const results = calculateResults();
                const submissionToExport: StudentSubmission = completedSubmission || {
                  id: `sub_${Date.now()}`,
                  quizId: testIdOrCode || 'direct_quiz',
                  quizCode: testIdOrCode || 'EXAM',
                  quizTitle: title,
                  subject: headerConfig?.subject || 'Chemistry',
                  studentName: candidateName.trim() || 'Candidate',
                  submittedAt: new Date().toISOString(),
                  durationSeconds: Math.floor((Date.now() - startTime) / 1000),
                  score: results.mcqEarned,
                  totalMarks: results.mcqTotal,
                  percentage: results.percentage,
                  violationsCount: violations.length,
                  proctoringLogs: violations.map((v, i) => ({
                    timestamp: v.timestamp,
                    event: v.detail,
                    strike: i + 1,
                    severity: v.type === 'blocked_shortcut' || v.type === 'multi_monitor' ? 'critical' : 'warning',
                    type: v.type,
                    detail: v.detail,
                    elapsedExamSeconds: v.elapsedExamSeconds,
                  })),
                  questionResults: results.questionResults,
                  topicBreakdown: Object.fromEntries(
                    Object.entries(results.topicStats).map(([topic, stat]) => [
                      topic,
                      {
                        totalMarks: stat.total,
                        earnedMarks: stat.earned,
                        percentage: stat.total > 0 ? Math.round((stat.earned / stat.total) * 100) : 0,
                      },
                    ])
                  ),
                  forensics: buildExamForensics(),
                };
                exportStudentFeedbackReportPdf(submissionToExport, undefined, { gradeThresholds });
              }}
            >
              🎓 1-Page Report Card (PDF)
            </button>

            {allowStudentScriptDownload && (
              <button
                className="sq-btn sq-btn-secondary"
                style={{
                  background: 'linear-gradient(135deg, #dc2626, #b91c1c)',
                  color: '#ffffff',
                  fontWeight: 800,
                  padding: '12px 24px',
                  borderRadius: '10px',
                  border: 'none',
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  fontSize: '0.9375rem',
                  boxShadow: '0 4px 12px rgba(220, 38, 38, 0.3)',
                }}
                onClick={() => {
                  const results = calculateResults();
                  const submissionToExport: StudentSubmission = completedSubmission || {
                    id: `sub_${Date.now()}`,
                    quizId: testIdOrCode || 'direct_quiz',
                    quizCode: testIdOrCode || 'EXAM',
                    quizTitle: title,
                    subject: headerConfig?.subject || 'Chemistry',
                    studentName: candidateName.trim() || 'Candidate',
                    submittedAt: new Date().toISOString(),
                    durationSeconds: Math.floor((Date.now() - startTime) / 1000),
                    score: results.mcqEarned,
                    totalMarks: results.mcqTotal,
                    percentage: results.percentage,
                    violationsCount: violations.length,
                    proctoringLogs: violations.map((v, i) => ({
                      timestamp: v.timestamp,
                      event: v.detail,
                      strike: i + 1,
                      severity: v.type === 'blocked_shortcut' || v.type === 'multi_monitor' ? 'critical' : 'warning',
                      type: v.type,
                      detail: v.detail,
                      elapsedExamSeconds: v.elapsedExamSeconds,
                    })),
                    questionResults: results.questionResults,
                    topicBreakdown: Object.fromEntries(
                      Object.entries(results.topicStats).map(([topic, stat]) => [
                        topic,
                        {
                          totalMarks: stat.total,
                          earnedMarks: stat.earned,
                          percentage: stat.total > 0 ? Math.round((stat.earned / stat.total) * 100) : 0,
                        },
                      ])
                    ),
                    forensics: buildExamForensics(),
                  };
                  exportIndividualStudentReportPdf(submissionToExport);
                }}
              >
                📄 Full Script PDF
              </button>
            )}

            {onExit && (
              <button className="sq-btn sq-btn-primary" onClick={onExit}>
                ← Return to Portal
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }


  const hasAnyHeaderTool = Boolean(
    (examAttachments && examAttachments.length > 0) ||
    hasResourceBooklet ||
    (allowPeriodicTable ?? false) ||
    (allowCalculator ?? false) ||
    (allowScratchpad ?? false)
  );

  // ─── Active Quiz Runner Screen ─────────────────────────────────────────────
  return (
    <div
      className={`student-runner-root ${securityEnabled ? 'sq-security-active' : ''}`}
      ref={containerRef}
      onContextMenu={(e) => securityEnabled && e.preventDefault()}
    >
      {/* Dynamic Per-Student Candidate Watermark */}
      {securityEnabled && enableWatermark && (
        <CandidateWatermark
          candidateName={candidateName}
          candidateNumber={candidateNumber}
          candidateClass={candidateClass}
          quizCode={resolvedQuizCode}
          sessionHash={sessionHash}
          variant="page"
        />
      )}

      {/* Top Header Bar */}
      <header
        ref={headerRef}
        className={`sq-runner-header ${hasAnyHeaderTool ? 'sq-runner-header--has-tools' : 'sq-runner-header--no-tools'}`}
      >
        <div className="sq-runner-title-group">
          <h2 className="sq-runner-title" title={title}>{title}</h2>
          <span className="sq-runner-subject">{headerConfig?.subject || 'Assessment'}</span>
        </div>

        {/* Interactive Exam Reference Tools (Row 2 on laptops <= 1439px, inline on wide desktops) */}
        <div className="sq-header-tools" role="toolbar" aria-label="Exam Reference Tools">
          {/* Teacher-Uploaded Reference Attachments */}
          {examAttachments && examAttachments.length > 0 && (
            <button
              type="button"
              className="sq-btn sq-tool-btn sq-tool-btn--attachments"
              onClick={() => setShowAttachmentModal(true)}
              title="Open Reference Attachments uploaded by teacher"
            >
              <span>📎</span>
              <span>Attachments</span>
              <span className="sq-tool-badge">
                {examAttachments.length}
              </span>
            </button>
          )}

          {/* Cambridge Insert / Resource Booklet (Only if exam contains explicit insert questions) */}
          {hasResourceBooklet && (
            <button
              type="button"
              className="sq-btn sq-tool-btn sq-tool-btn--booklet"
              onClick={() => {
                if (currentQuestionBookletTrigger) {
                  openResourceBooklet(currentQuestionBookletTrigger.refId);
                  return;
                }
                for (const sub of currentQuestion?.sub_questions || []) {
                  const subTrig = getSubQuestionBookletTrigger(
                    sub,
                    currentQuestion,
                    currentIndex,
                    bookletResources
                  );
                  if (subTrig) {
                    openResourceBooklet(subTrig.refId);
                    return;
                  }
                }
                openResourceBooklet(null);
              }}
              title="Open Cambridge Insert / Resource Booklet (Maps, Photos, Figures)"
            >
              <span>📖</span>
              <span>Resource Booklet</span>
            </button>
          )}

          {(allowPeriodicTable ?? false) && (
            <button
              type="button"
              className="sq-btn sq-tool-btn sq-tool-btn--periodic"
              onClick={() => setShowPeriodicTable(true)}
              title="Open Cambridge Periodic Table of Elements & Physical Constants"
            >
              <span>🧪</span>
              <span>Periodic Table</span>
            </button>
          )}

          {(allowCalculator ?? false) && (
            <button
              type="button"
              className="sq-btn sq-tool-btn sq-tool-btn--calculator"
              onClick={() => setShowCalculator(true)}
              title={calculatorType === 'basic' ? "Open Basic Calculator" : "Open Scientific Calculator"}
            >
              <span>🧮</span>
              <span>Calculator</span>
            </button>
          )}

          {(allowScratchpad ?? false) && (
            <button
              type="button"
              className="sq-btn sq-tool-btn sq-tool-btn--scratchpad"
              onClick={() => setShowScratchpad(true)}
              title="Open In-Exam Rough Work & Scratchpad Sheet"
            >
              <span>📝</span>
              <span>Scratchpad</span>
            </button>
          )}

          {/* Quick Question Jump Pill (visible on compact viewports where sidebar navigator collapses) */}
          <button
            type="button"
            className="sq-btn sq-tool-btn sq-tool-btn--qnav sq-header-nav-btn"
            onClick={() => setShowMobileNav(true)}
            title="Open Question Navigator Matrix"
          >
            <span>📋</span>
            <span>Q {currentIndex + 1}/{questions.length}</span>
            <span className="sq-tool-subcount">({quizStats.answeredItems}/{quizStats.totalItems})</span>
          </button>
        </div>

        <div className="sq-header-actions">
          {/* Exam Text Size Controls */}
          <div className="sq-font-scale-group" role="group" aria-label="Text size">
            <button
              type="button"
              className="sq-font-scale-btn"
              onClick={decreaseExamFontScale}
              disabled={examFontScale <= EXAM_FONT_SCALE_STEPS[0]}
              title="Decrease text size"
              aria-label="Decrease text size"
            >
              A-
            </button>
            <button
              type="button"
              className="sq-font-scale-btn sq-font-scale-reset"
              onClick={resetExamFontScale}
              disabled={examFontScale === 1}
              title="Reset text size to 100%"
              aria-label={`Current text size ${Math.round(examFontScale * 100)} percent, click to reset`}
            >
              {Math.round(examFontScale * 100)}%
            </button>
            <button
              type="button"
              className="sq-font-scale-btn"
              onClick={increaseExamFontScale}
              disabled={examFontScale >= EXAM_FONT_SCALE_STEPS[EXAM_FONT_SCALE_STEPS.length - 1]}
              title="Increase text size"
              aria-label="Increase text size"
            >
              A+
            </button>
          </div>

          {/* Violations Badge */}
          {securityEnabled && (strikeCount > 0 || violations.length > 0) && (
            <div className="sq-violation-badge" title="Security alerts recorded">
              ⚠️ {strikeCount || violations.length} strike{(strikeCount || violations.length) !== 1 ? 's' : ''}
              {totalPenaltySeconds > 0 && ` (-${Math.round(totalPenaltySeconds / 60)}m)`}
            </div>
          )}

          {/* Countdown Timer */}
          {isExamMode && (
            <div className={`sq-timer-pill ${timeLeft < 300 ? 'sq-timer-pill--urgent' : ''}`}>
              <span>⏱️</span>
              <span className="sq-timer-clock">{formatTimer(timeLeft)}</span>
            </div>
          )}

          {/* Guarded Mid-Exam Emergency Save & Exit */}
          {!hideEmergencyExamButton && (
            <button
              type="button"
              className="sq-btn sq-tool-btn sq-tool-btn--emergency sq-btn-emergency-exit"
              onClick={() => setShowEmergencyExitModal(true)}
              title="Emergency Save & Exit (Use only if Wi-Fi is permanently down, device battery is critically low, or room evacuation is ordered)"
            >
              <span>⚠️</span>
              <span className="sq-emergency-label-full">Emergency Save</span>
              <span className="sq-emergency-label-short">Save</span>
            </button>
          )}

          {/* Submit Action */}
          <button
            type="button"
            className="sq-btn sq-btn-finish"
            onClick={() => setShowSubmitModal(true)}
          >
            Finish & Submit
          </button>
        </div>
      </header>

      {/* Live Teacher Announcement Banner */}
      {teacherAnnouncement && (
        <div
          className="sq-announcement-banner animate-fade-in"
          style={{
            background: 'linear-gradient(135deg, #2563eb, #1d4ed8)',
            color: '#ffffff',
            padding: '12px 20px',
            fontWeight: 700,
            fontSize: '0.9375rem',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '12px',
            boxShadow: '0 4px 12px rgba(37, 99, 235, 0.3)',
            zIndex: 50,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <span style={{ fontSize: '1.25rem' }}>📢</span>
            <div>
              <span style={{ fontSize: '0.75rem', textTransform: 'uppercase', letterSpacing: '0.05em', opacity: 0.9 }}>
                Invigilator Announcement
              </span>
              <div style={{ fontSize: '0.9375rem', fontWeight: 600 }}>{teacherAnnouncement}</div>
            </div>
          </div>
          <button
            type="button"
            style={{
              background: 'rgba(255, 255, 255, 0.2)',
              border: 'none',
              color: '#ffffff',
              padding: '4px 10px',
              borderRadius: '6px',
              cursor: 'pointer',
              fontSize: '0.8125rem',
              fontWeight: 700,
            }}
            onClick={() => setTeacherAnnouncement(null)}
          >
            Dismiss ✕
          </button>
        </div>
      )}

      {/* Time Remaining Warning Banner */}
      {timeWarning && (
        <div
          className="animate-fade-in"
          style={{
            background: 'linear-gradient(135deg, #f59e0b, #d97706)',
            color: '#ffffff',
            padding: '10px 18px',
            fontWeight: 800,
            fontSize: '0.875rem',
            textAlign: 'center',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: '8px',
            boxShadow: '0 4px 12px rgba(217, 119, 6, 0.3)',
          }}
        >
          <span>{timeWarning}</span>
          <button
            type="button"
            onClick={() => setTimeWarning(null)}
            style={{
              background: 'rgba(0,0,0,0.2)',
              border: 'none',
              color: '#ffffff',
              borderRadius: '4px',
              padding: '2px 6px',
              cursor: 'pointer',
              marginLeft: '8px',
              fontSize: '0.75rem',
            }}
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Security Banner Alert */}
      {securityAlert && (
        <div className="sq-security-alert-bar animate-fade-in">
          <span>{securityAlert}</span>
          <button
            type="button"
            className="sq-alert-dismiss"
            onClick={() => setSecurityAlert(null)}
          >
            ✕
          </button>
        </div>
      )}

      {/* Hardware Keyboard Lock Capability Notice */}
      {keyboardLockAvailable === false && hasStarted && !isSubmitted && !isGrading && isExamMode && securityEnabled && (
        <div
          className="sq-security-alert-bar animate-fade-in"
          style={{ background: 'rgba(245, 158, 11, 0.15)', borderColor: 'rgba(245, 158, 11, 0.4)', color: '#d97706' }}
        >
          <span>ℹ️ Notice: Hardware keyboard lock is unsupported in this browser. Please avoid pressing Esc, F11, or system shortcut keys during the exam.</span>
        </div>
      )}

      {/* ─── IELTS Persistent Listening Audio Bar ────────────────────────────── */}
      {currentAudioUrl && (
        <div className="sq-ielts-audio-bar animate-fade-in">
          <div className="sq-ielts-audio-inner">
            <ExamAudioPlayer
              audioUrl={currentAudioUrl}
              metadata={currentAudioMeta}
              title={currentAudioMeta?.title || `${currentAudioQuestionRange || `Question ${currentIndex + 1}`} Listening Track`}
              isIeltsMode={true}
              questionRangeLabel={currentAudioQuestionRange}
              initialCurrentTime={audioProgress[currentAudioUrl]?.currentTime || 0}
              initialPlayedCount={audioProgress[currentAudioUrl]?.playedCount || 0}
              onTimeUpdate={(time) => handleAudioTimeUpdate(currentAudioUrl, time)}
              onPlayCountChange={(rem, count) => handleAudioPlayCountChange(currentAudioUrl, rem, count)}
              maxPlaysAllowed={
                currentAudioMeta?.play_limit !== undefined
                  ? currentAudioMeta.play_limit
                  : (isLanguageExam ? 2 : null)
              }
              allowTranscript={isSubmitted || !isExamMode}
            />
          </div>
        </div>
      )}



      {/* ─── Pinned Question Bar Under Navigation Bar ────────────────────────────── */}
      {hasStarted && !isSubmitted && isStemScrolledPast && currentQuestion && (
        <div className="sq-pinned-question-bar animate-fade-in">
          <div className="sq-pinned-question-container">
            <div className="sq-pinned-question-left">
              <span className="sq-pinned-question-badge">
                Q{currentIndex + 1}
                <span style={{ opacity: 0.85, fontSize: '0.6875rem', fontWeight: 600 }}>
                  [{currentQuestion.marks || 1}m]
                </span>
              </span>
              <div className="sq-pinned-question-text">
                <ExamMathText content={promptText} />
              </div>
            </div>
            <button
              type="button"
              className="sq-pinned-scroll-down-btn"
              onClick={handleScrollToQuestionStem}
              title="Return to Question Prompt"
            >
              <span>⬆️ Question Prompt</span>
            </button>
          </div>
        </div>
      )}

      {/* Main Runner Body */}
      <main
        className={`sq-runner-body ${isReadingSplitActive ? 'sq-runner-body--reading-split' : ''}`}
        style={{ '--sq-font-scale': examFontScale } as React.CSSProperties}
      >
        {/* Left / Center: Question View */}
        <section className="sq-question-panel">
          <div className="sq-question-card animate-scale-up" ref={questionCardRef} key={currentIndex}>
            <div className="sq-q-top-row">
              <div className="sq-q-badge-wrap">
                <span className="sq-q-number-badge">
                  Question {currentIndex + 1} of {questions.length}
                  {currentQuestion?.question_number && String(currentQuestion.question_number).trim() !== String(currentIndex + 1) && (
                    <span style={{ opacity: 0.75, marginLeft: '6px', fontWeight: 500 }}>
                      (Q{currentQuestion.question_number})
                    </span>
                  )}
                </span>
                {currentQuestion?.topic && (
                  <span className="sq-q-topic-badge">{currentQuestion.topic}</span>
                )}
              </div>
              <span className="sq-q-marks-pill">[{currentQuestion?.marks || 1} mark{currentQuestion?.marks !== 1 ? 's' : ''}]</span>
            </div>

            <div className={isReadingSplitActive ? 'sq-reading-split-grid' : 'sq-reading-stacked-flow'}>
              {/* Active Stimulus / Reading Passage for Multi-Question Sections */}
              {activeReadingPassage && (
                <div className="sq-stimulus-card">
                  <div className="sq-stimulus-header">
                    <span className="sq-stimulus-title">📖 Reference Reading Passage</span>
                    {activeReadingPassage.length >= 600 && (
                      <button
                        type="button"
                        className="sq-layout-toggle-btn"
                        onClick={() => setReadingLayoutMode((m) => (m === 'split' ? 'stacked' : 'split'))}
                        title="Toggle side-by-side or stacked reading passage layout"
                      >
                        {readingLayoutMode === 'split' ? '▤ Stacked View' : '▥ Split View'}
                      </button>
                    )}
                  </div>
                  <div className="sq-stimulus-body">
                    <ExamMathText content={activeReadingPassage} />
                  </div>
                </div>
              )}

              <div className={isReadingSplitActive ? 'sq-question-work-pane' : undefined}>

                {/* Question Stem & Interactive Target Area */}
                <div ref={questionTargetRef} className="sq-question-interactive-target">
                  {(() => {
                    const isStemArabic = isDominantlyArabicText(promptText || currentQuestion?.question_text || '');
                    return (
                      <div
                        className={`sq-q-stem ${isStemArabic ? 'sq-q-stem--arabic' : ''}`}
                        dir={isStemArabic ? 'rtl' : 'ltr'}
                      >
                        {isCurrentInlineGap ? (
                          <InlineGapText
                            content={stemDisplayText}
                            values={(() => {
                              const raw = answers[currentIndex];
                              if (!raw) return {};
                              if (typeof raw === 'object') return raw;
                              const str = String(raw).trim();
                              if (str.startsWith('{')) {
                                try { return JSON.parse(str); } catch { }
                              }
                              return { 'gap_1': str, '1': str };
                            })()}
                            onGapChange={(gapId, val) => {
                              if (isSubmitted || isGrading || isSubmittingRef.current || (isExamMode && timeLeft <= 0)) return;
                              const raw = answers[currentIndex];
                              let currentMap: Record<string, string> = {};
                              if (typeof raw === 'string' && raw.startsWith('{')) {
                                try { currentMap = JSON.parse(raw); } catch { }
                              } else if (raw) {
                                currentMap['gap_1'] = String(raw);
                              }
                              currentMap[gapId] = val;
                              const nextSerialized = JSON.stringify(currentMap);
                              recordAnswerChange(currentIndex, raw, nextSerialized);
                              setAnswers((prev) => ({
                                ...prev,
                                [currentIndex]: nextSerialized,
                              }));
                            }}
                          />
                        ) : (
                          <ExamMathText content={stemDisplayText} />
                        )}
                      </div>
                    );
                  })()}
                </div>

                {/* Structured / Fillable Data Tables (e.g. Table 6.1) */}
                {shouldShowCurrentDataTables && currentQuestion?.data_tables && (
                  <div style={{ margin: '10px 0 16px' }}>
                    <ExamDataTable
                      tables={currentQuestion.data_tables}
                      isInteractive={!isSubmitted && hasCurrentBlankDataTable}
                      userAnswers={currentDataTableAnswers}
                      onCellChange={(cellKey, val) => handleDataTableCellChange(dataTableAnswerKey, cellKey, val)}
                    />
                  </div>
                )}

                {/* Insert / Resource Booklet Trigger Button */}
                {currentQuestionBookletTrigger && (
                  <div style={{ margin: '8px 0 12px' }}>
                    <button
                      type="button"
                      className="sq-btn"
                      style={{
                        background: 'rgba(14, 165, 233, 0.12)',
                        color: '#0284c7',
                        border: '1px solid rgba(14, 165, 233, 0.35)',
                        borderRadius: '8px',
                        fontSize: '0.8125rem',
                        fontWeight: 700,
                        padding: '6px 14px',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '8px',
                        cursor: 'pointer',
                      }}
                      onClick={() => openResourceBooklet(currentQuestionBookletTrigger.refId)}
                      title="Open Resource Booklet to view maps, photos, notes, or diagrams referenced in this question"
                    >
                      <span>📖</span>
                      <span>Open {currentQuestionBookletTrigger.label} in Resource Booklet</span>
                    </button>
                  </div>
                )}

                {/* Question Diagrams / Figures / SVG */}
                {(() => {
                  const stemDiagramUrls = resolveQuestionImageUrlsExcludingStandaloneSvg(currentQuestion);
                  if (currentQuestion?.svg_content && stemDiagramUrls.length === 0) {
                    return (
                      <div className="sq-q-diagram-wrap" style={{ position: 'relative' }}>
                        <div
                          className="exam-svg-wrap"
                          style={{ margin: '0 auto', maxWidth: '560px' }}
                          dangerouslySetInnerHTML={{ __html: currentQuestion.svg_content }}
                        />
                        {securityEnabled && enableWatermark && (
                          <CandidateWatermark
                            candidateName={candidateName}
                            candidateNumber={candidateNumber}
                            candidateClass={candidateClass}
                            quizCode={resolvedQuizCode}
                            sessionHash={sessionHash}
                            variant="diagram"
                          />
                        )}
                      </div>
                    );
                  }
                  if (stemDiagramUrls.length === 0) return null;
                  return (
                    <div className="sq-q-diagrams-stack">
                      {stemDiagramUrls.map((imgUrl, figIdx) => (
                        <div key={figIdx} className="sq-q-diagram-wrap" style={{ position: 'relative' }}>
                          <img
                            src={imgUrl}
                            alt={`Diagram ${figIdx + 1} for Question ${currentIndex + 1}`}
                            className="sq-q-diagram-img"
                            loading="lazy"
                            decoding="async"
                            draggable={false}
                            onContextMenu={(e) => { if (securityEnabled) e.preventDefault(); }}
                            onClick={() => setZoomedImage(imgUrl)}
                            title="Click to zoom diagram"
                          />
                          {stemDiagramUrls.length > 1 && (
                            <div className="sq-q-diagram-figure-label">Figure {figIdx + 1}</div>
                          )}
                          {securityEnabled && enableWatermark && (
                            <CandidateWatermark
                              candidateName={candidateName}
                              candidateNumber={candidateNumber}
                              candidateClass={candidateClass}
                              quizCode={resolvedQuizCode}
                              sessionHash={sessionHash}
                              variant="diagram"
                            />
                          )}
                        </div>
                      ))}
                    </div>
                  );
                })()}

                {/* 1. MCQ / Multi-Select Choices Input (Supports per-option diagrams) */}
                {(currentQuestion?.question_style === 'Multiple Choice' || currentQuestion?.question_style === 'Multiple Select' || (currentQuestion?.options && currentQuestion.options.length > 0 && currentQuestion.question_style !== 'Structured')) && currentQuestion?.options && currentQuestion.options.length > 0 ? (() => {
                  const hasOptionImages = hasAnyOptionDiagrams(currentQuestion, currentQuestion.options);
                  return (
                    <div className={`sq-choices-list ${hasOptionImages ? 'sq-choices-list--visual-grid' : ''}`}>
                      {isMultiSelect && (
                        <div className="sq-choices-multiselect-hint" style={{ marginBottom: 8, fontSize: '0.8125rem', color: '#2563eb', fontWeight: 700 }}>
                          ☑ Multiple Select: Tick all choices that apply
                        </div>
                      )}
                      {currentQuestion.options.map((optionText, oIdx) => {
                        const { displayLetter, isSelected, isArabicQ } = getMcqChoiceDisplayState(
                          currentQuestion,
                          answers[currentIndex],
                          oIdx,
                          isMultiSelect
                        );
                        const optImgUrl = resolveOptionDiagramUrl(currentQuestion, oIdx, optionText);
                        const cleanedOptText = cleanOptionText(stripInlineMarkdownImage(optionText), oIdx);
                        return (
                          <button
                            key={oIdx}
                            type="button"
                            className={`sq-choice-btn ${isSelected ? 'sq-choice-btn--selected' : ''} ${isArabicQ ? 'sq-choice-btn--arabic' : ''} ${optImgUrl ? 'sq-choice-btn--with-diagram' : ''}`}
                            onClick={() => handleSelectOption(oIdx)}
                            aria-pressed={isSelected}
                            dir={isArabicQ ? 'rtl' : 'auto'}
                          >
                            {optImgUrl ? (
                              <>
                                <div className="sq-choice-btn-head">
                                  <span
                                    className={`sq-choice-letter ${isArabicQ ? 'sq-choice-letter--arabic' : ''}`}
                                    style={isMultiSelect ? { borderRadius: '4px', fontSize: '0.9375rem' } : undefined}
                                  >
                                    {isMultiSelect ? (isSelected ? '✓' : displayLetter) : displayLetter}
                                  </span>
                                  {cleanedOptText && (
                                    <span className="sq-choice-text"><ExamMathText content={cleanedOptText} /></span>
                                  )}
                                </div>
                                <div className="sq-choice-diagram-wrap">
                                  <img
                                    src={optImgUrl}
                                    alt={`Option ${displayLetter} diagram`}
                                    className="sq-choice-diagram-img"
                                    loading="lazy"
                                    decoding="async"
                                    draggable={false}
                                    onContextMenu={(e) => { if (securityEnabled) e.preventDefault(); }}
                                  />
                                  <span
                                    role="button"
                                    tabIndex={0}
                                    className="sq-choice-zoom-trigger"
                                    title={`Zoom Option ${displayLetter} diagram`}
                                    aria-label={`Zoom Option ${displayLetter} diagram`}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setZoomedImage(optImgUrl);
                                    }}
                                    onKeyDown={(e) => {
                                      if (e.key === 'Enter' || e.key === ' ') {
                                        e.preventDefault();
                                        e.stopPropagation();
                                        setZoomedImage(optImgUrl);
                                      }
                                    }}
                                  >
                                    🔍
                                  </span>
                                  {securityEnabled && enableWatermark && (
                                    <CandidateWatermark
                                      candidateName={candidateName}
                                      candidateNumber={candidateNumber}
                                      candidateClass={candidateClass}
                                      quizCode={resolvedQuizCode}
                                      sessionHash={sessionHash}
                                      variant="diagram"
                                    />
                                  )}
                                </div>
                              </>
                            ) : (
                              <>
                                <span
                                  className={`sq-choice-letter ${isArabicQ ? 'sq-choice-letter--arabic' : ''}`}
                                  style={isMultiSelect ? { borderRadius: '4px', fontSize: '0.9375rem' } : undefined}
                                >
                                  {isMultiSelect ? (isSelected ? '✓' : displayLetter) : displayLetter}
                                </span>
                                <span className="sq-choice-text"><ExamMathText content={cleanedOptText} /></span>
                              </>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  );
                })() : currentQuestion?.sub_questions && currentQuestion.sub_questions.length > 0 && !currentTable && currentQuestion.question_style !== 'Multiple Choice' && currentQuestion.question_style !== 'Multiple Select' ? (
                  /* 2. Multi-Part Sub-Questions Stream if structured */
                  <div className="sq-sub-questions-list" style={{ marginTop: 16, display: 'flex', flexDirection: 'column', gap: 16 }}>
                    {currentQuestion.sub_questions.map((sub, sIdx) => {
                      const subKey = `${currentIndex}_${sIdx}`;
                      const subVal = String(answers[subKey] || '');
                      return (
                        <div
                          key={sIdx}
                          className="sq-sub-card"
                          style={{
                            background: 'var(--color-surface-sunken)',
                            padding: '16px',
                            borderRadius: 'var(--radius-lg)',
                            border: '1px solid var(--color-border)',
                          }}
                        >
                          <div className="sq-sub-header" style={{ display: 'flex', alignItems: 'baseline', gap: 10, marginBottom: 10 }}>
                            <span className="sq-sub-id" style={{ fontWeight: 800, color: 'var(--color-primary-500)' }}>({sub.sub_id})</span>
                            <div className="sq-sub-text" style={{ flex: 1 }}>
                              {hasInlineGaps(sub.question_text || '') ? (
                                <InlineGapText
                                  content={sub.question_text || ''}
                                  values={(() => {
                                    const raw = answers[subKey];
                                    if (!raw) return {};
                                    if (typeof raw === 'object') return raw;
                                    const str = String(raw).trim();
                                    if (str.startsWith('{')) {
                                      try { return JSON.parse(str); } catch { }
                                    }
                                    return { 'gap_1': str, '1': str };
                                  })()}
                                  onGapChange={(gapId, val) => {
                                    if (isSubmitted || isGrading || isSubmittingRef.current || (isExamMode && timeLeft <= 0)) return;
                                    const raw = answers[subKey];
                                    let currentMap: Record<string, string> = {};
                                    if (typeof raw === 'string' && raw.startsWith('{')) {
                                      try { currentMap = JSON.parse(raw); } catch { }
                                    } else if (raw) {
                                      currentMap['gap_1'] = String(raw);
                                    }
                                    currentMap[gapId] = val;
                                    const nextSerialized = JSON.stringify(currentMap);
                                    recordAnswerChange(currentIndex, raw, nextSerialized);
                                    setAnswers((prev) => ({
                                      ...prev,
                                      [subKey]: nextSerialized,
                                    }));
                                  }}
                                />
                              ) : (
                                <ExamMathText content={sub.question_text || ''} />
                              )}
                            </div>
                            <span className="sq-sub-marks" style={{ fontWeight: 700, fontSize: '0.8125rem', color: 'var(--color-text-secondary)' }}>
                              [{sub.marks || 1} mark{sub.marks !== 1 ? 's' : ''}]
                            </span>
                          </div>

                          {/* Sub-Question Audio Indicator */}
                          {sub.audio_url && (
                            <div className="sq-sub-audio-chip" style={{ margin: '6px 0 10px', fontSize: '0.8125rem', color: '#38bdf8', display: 'flex', alignItems: 'center', gap: 6 }}>
                              <span>🎧</span>
                              <span>Part ({sub.sub_id}) Audio active in top listening bar</span>
                            </div>
                          )}

                          {/* Sub-Question Resource Booklet Trigger */}
                          {(() => {
                            const subTrigger = getSubQuestionBookletTrigger(
                              sub,
                              currentQuestion,
                              currentIndex,
                              bookletResources
                            );
                            if (
                              !subTrigger ||
                              (currentQuestionBookletTrigger &&
                                normalizeResourceKey(subTrigger.refId) ===
                                normalizeResourceKey(currentQuestionBookletTrigger.refId))
                            ) {
                              return null;
                            }
                            return (
                              <div style={{ margin: '6px 0 10px' }}>
                                <button
                                  type="button"
                                  className="sq-btn"
                                  style={{
                                    background: 'rgba(14, 165, 233, 0.12)',
                                    color: '#0284c7',
                                    border: '1px solid rgba(14, 165, 233, 0.35)',
                                    borderRadius: '8px',
                                    fontSize: '0.8125rem',
                                    fontWeight: 700,
                                    padding: '6px 12px',
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: '8px',
                                    cursor: 'pointer',
                                  }}
                                  onClick={() => openResourceBooklet(subTrigger.refId)}
                                  title="Open Resource Booklet for this sub-question"
                                >
                                  <span>📖</span>
                                  <span>Open {subTrigger.label} in Resource Booklet</span>
                                </button>
                              </div>
                            );
                          })()}

                          {/* Sub-Question Diagram(s) / SVG (if specifically attached to this sub-part) */}
                          {(() => {
                            const subStemUrls = resolveQuestionImageUrlsExcludingStandaloneSvg(sub);
                            if (sub.svg_content && subStemUrls.length === 0) {
                              return (
                                <div className="sq-sub-diagram-wrap" style={{ margin: '8px 0 12px', position: 'relative' }}>
                                  <div
                                    className="exam-svg-wrap"
                                    style={{ margin: '0 auto', maxWidth: '540px' }}
                                    dangerouslySetInnerHTML={{ __html: sub.svg_content }}
                                  />
                                  {securityEnabled && enableWatermark && (
                                    <CandidateWatermark
                                      candidateName={candidateName}
                                      candidateNumber={candidateNumber}
                                      candidateClass={candidateClass}
                                      quizCode={resolvedQuizCode}
                                      sessionHash={sessionHash}
                                      variant="diagram"
                                    />
                                  )}
                                </div>
                              );
                            }
                            if (subStemUrls.length === 0) return null;
                            return (
                              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', margin: '8px 0 12px' }}>
                                {subStemUrls.map((sImgUrl, sImgIdx) => (
                                  <div key={sImgIdx} className="sq-sub-diagram-wrap" style={{ position: 'relative' }}>
                                    <img
                                      src={sImgUrl}
                                      alt={`Diagram ${sImgIdx + 1} for ${sub.sub_id}`}
                                      className="sq-q-diagram-img"
                                      loading="lazy"
                                      decoding="async"
                                      draggable={false}
                                      onContextMenu={(e) => { if (securityEnabled) e.preventDefault(); }}
                                      style={{ maxHeight: '280px', borderRadius: '8px', cursor: 'zoom-in' }}
                                      onClick={() => setZoomedImage(sImgUrl)}
                                      title="Click to zoom diagram"
                                    />
                                    {subStemUrls.length > 1 && (
                                      <div className="sq-q-diagram-figure-label">Figure {sImgIdx + 1}</div>
                                    )}
                                    {securityEnabled && enableWatermark && (
                                      <CandidateWatermark
                                        candidateName={candidateName}
                                        candidateNumber={candidateNumber}
                                        candidateClass={candidateClass}
                                        quizCode={resolvedQuizCode}
                                        sessionHash={sessionHash}
                                        variant="diagram"
                                      />
                                    )}
                                  </div>
                                ))}
                              </div>
                            );
                          })()}

                          {/* Sub-Question Data Tables if attached directly to this sub-part */}
                          {sub.data_tables && sub.data_tables.length > 0 && (hasBlankDataTableCells(sub.data_tables) || !hasMarkdownTable(sub.question_text || '')) && (
                            <div style={{ margin: '8px 0 12px' }}>
                              <ExamDataTable
                                tables={sub.data_tables}
                                isInteractive={!isSubmitted && hasBlankDataTableCells(sub.data_tables)}
                                userAnswers={parseTableCellAnswers(answers[subKey])}
                                onCellChange={(cellKey, val) => handleDataTableCellChange(subKey, cellKey, val)}
                              />
                            </div>
                          )}

                          {/* Status indicator if this sub-question owns the interactive parent table above */}
                          {hasCurrentBlankDataTable &&
                            currentQuestion &&
                            sIdx === findTableCompletionSubIndex(currentQuestion) && (
                              <div
                                style={{
                                  margin: '4px 0 10px',
                                  padding: '8px 12px',
                                  borderRadius: '8px',
                                  background: Object.values(currentDataTableAnswers).some(Boolean)
                                    ? 'rgba(16, 185, 129, 0.1)'
                                    : 'rgba(59, 130, 246, 0.08)',
                                  border: Object.values(currentDataTableAnswers).some(Boolean)
                                    ? '1px solid rgba(16, 185, 129, 0.35)'
                                    : '1px solid rgba(59, 130, 246, 0.3)',
                                  fontSize: '0.8125rem',
                                  fontWeight: 600,
                                  color: Object.values(currentDataTableAnswers).some(Boolean) ? '#047857' : '#1d4ed8',
                                }}
                              >
                                {Object.values(currentDataTableAnswers).some(Boolean)
                                  ? `✓ Table cell response recorded (${Object.values(currentDataTableAnswers).filter(Boolean).join(', ')})`
                                  : '↑ Type your answer directly into the empty cell in the interactive table above.'}
                              </div>
                            )}

                          {!hasInlineGaps(sub.question_text || '') && !hasBlankDataTableCells(sub.data_tables) && !(hasCurrentBlankDataTable && currentQuestion && sIdx === findTableCompletionSubIndex(currentQuestion)) && (() => {
                            const subDomainInfo = classifyQuestionDomain(currentQuestion, sub, examDomainContext);
                            const isSubWritingTask = Boolean(
                              /(?:write|minimum(?:\s+of)?)\s+(?:at\s+least\s+)?\d{2,4}\s+words\b/i.test(sub.question_text || '') ||
                              (/^writing\b/i.test(currentQuestion?.topic || '') && subDomainInfo.isLanguage)
                            );
                            const autoShowSubTools = !isSubWritingTask && subDomainInfo.isStemOrMath;
                            const showSubSymbolBar =
                              manualMathHelperTargets[subKey] !== undefined
                                ? manualMathHelperTargets[subKey]
                                : autoShowSubTools;

                            return (
                              <div className="sq-sub-input-wrap">
                                {showSubSymbolBar && renderQuickSymbolToolbar(subKey, subDomainInfo.domain, true)}
                                <textarea
                                  ref={(el) => {
                                    structuredTextareaRefs.current[subKey] = el;
                                  }}
                                  className="sq-text-answer-area"
                                  dir="auto"
                                  placeholder={
                                    subDomainInfo.isStemOrMath || showSubSymbolBar
                                      ? `Type answer, equation, or steps for (${sub.sub_id})...`
                                      : `Type answer for part (${sub.sub_id})...`
                                  }
                                  value={subVal}
                                  onChange={(e) => handleSubAnswerChange(subKey, e.target.value)}
                                  rows={3}
                                  spellCheck={false}
                                  autoCorrect="off"
                                  autoCapitalize="none"
                                  style={{
                                    width: '100%',
                                    minHeight: '80px',
                                    padding: '10px 14px',
                                    borderRadius: 'var(--radius-md)',
                                    border: '1.5px solid var(--color-border)',
                                    background: 'var(--color-surface)',
                                    color: 'var(--color-text-primary)',
                                    fontSize: '0.875rem',
                                    outline: 'none',
                                    boxSizing: 'border-box',
                                    resize: 'vertical',
                                  }}
                                />
                                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, marginTop: 4, fontSize: '0.75rem', color: 'var(--color-text-tertiary)' }}>
                                  <span>Auto-saved continuously</span>
                                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                    {!isSubWritingTask && renderMathHelperToggleButton(subKey, showSubSymbolBar)}
                                    {subVal.trim() && (
                                      <span style={{ fontWeight: 600 }}>
                                        {getWordCount(subVal).words} word{getWordCount(subVal).words !== 1 ? 's' : ''} • {getWordCount(subVal).chars} chars
                                      </span>
                                    )}
                                  </div>
                                </div>
                                {subVal.trim() && (
                                  <div className="sq-answer-preview-card" style={{ marginTop: 6 }}>
                                    <div className="sq-answer-preview-header">
                                      <span>👁️</span>
                                      <span>Part ({sub.sub_id}) Formatted Preview</span>
                                    </div>
                                    <ExamMathText content={subVal} />
                                  </div>
                                )}
                              </div>
                            );
                          })()}
                        </div>
                      );
                    })}
                  </div>
                ) : currentTable ? (
                  /* 3. Interactive Matching / Classification Table Response */
                  <div className="sq-interactive-table-card animate-fade-in">
                    <div className="sq-table-hint-bar">
                      <span className="sq-table-hint-tag">
                        <span>📊</span>
                        <span>
                          {currentQuestion?.question_style === 'Table Choice'
                            ? 'Table Choice: Click your choice for each row'
                            : 'Interactive Classification Table: Click your choice for each row'}
                        </span>
                      </span>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                        <span style={{ fontWeight: 700, fontSize: '0.8125rem', color: 'var(--color-text-secondary)' }}>
                          {Object.keys(currentTableSelections).length} of {currentTable.rows.length} rows answered
                        </span>
                        {Object.keys(currentTableSelections).length > 0 && !isSubmitted && (
                          <button
                            type="button"
                            onClick={handleClearTable}
                            style={{
                              background: 'none',
                              border: 'none',
                              color: '#ef4444',
                              fontSize: '0.75rem',
                              fontWeight: 700,
                              cursor: 'pointer',
                              textDecoration: 'underline',
                            }}
                          >
                            Reset
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="sq-interactive-table-wrap">
                      <table className="sq-interactive-table">
                        <thead>
                          <tr>
                            <th><ExamMathText content={currentTable.headerCells[0] || 'Item / Prompt'} /></th>
                            {currentTable.headerCells.slice(1).map((h, hi) => (
                              <th key={hi}><ExamMathText content={h} /></th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {currentTable.rows.map((row, ri) => (
                            <tr key={ri}>
                              <td>
                                <span className="sq-table-row-label"><ExamMathText content={row.label} /></span>
                              </td>
                              {currentTable.headerCells.slice(1).map((colName, ci) => {
                                const isSelected = currentTableSelections[row.label] === colName;
                                return (
                                  <td key={ci} style={{ textAlign: 'center' }}>
                                    <button
                                      type="button"
                                      className={`sq-table-cell-btn ${isSelected ? 'sq-table-cell-btn--active' : ''}`}
                                      onClick={() => handleTableSelectCell(row.label, colName)}
                                      disabled={isSubmitted}
                                      title={`Click to choose "${colName}" for "${row.label}"`}
                                    >
                                      {isSelected ? `✓ ${colName}` : colName}
                                    </button>
                                  </td>
                                );
                              })}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>

                    {answers[currentIndex] && typeof answers[currentIndex] === 'string' && String(answers[currentIndex]).trim() && (
                      <div style={{ marginTop: 12, padding: '8px 12px', background: 'var(--color-surface)', borderRadius: '8px', border: '1px solid var(--color-border)', fontSize: '0.8125rem', color: 'var(--color-text-secondary)' }}>
                        <span style={{ fontWeight: 700, color: 'var(--color-primary-600)', marginRight: 6 }}>Your Table Selection:</span>
                        <span>{String(answers[currentIndex])}</span>
                      </div>
                    )}
                  </div>
                ) : (isCurrentInlineGap || hasCurrentBlankDataTable) ? null : (
                  /* 4. Structured Single Response Text Box */
                  (() => {
                    const rawAnsStr = String(answers[currentIndex] || '');
                    const wordCounts = getWordCount(rawAnsStr);
                    const metMinWords = minWordTarget !== null && wordCounts.words >= minWordTarget;
                    const singleKey = String(currentIndex);
                    const autoShowMathTools = !isWritingEssayTask && currentQuestionDomain.isStemOrMath;
                    const showSingleSymbolBar =
                      manualMathHelperTargets[singleKey] !== undefined
                        ? manualMathHelperTargets[singleKey]
                        : autoShowMathTools;
                    const showMathMetaAndPreview = !isWritingEssayTask && (showSingleSymbolBar || currentQuestionDomain.isStemOrMath);

                    return (
                      <div className="sq-structured-input-box">
                        <div className="sq-input-label-row">
                          <label className="sq-input-label">
                            <span>✍️</span>
                            <span>
                              {isWritingEssayTask
                                ? 'Your Academic Writing Response:'
                                : currentQuestionDomain.isChemistry
                                  ? 'Your Response / Chemical Formula / Calculation:'
                                  : showMathMetaAndPreview
                                    ? 'Your Response / Math & Formula:'
                                    : 'Your Response / Written Answer:'}
                            </span>
                          </label>
                          {(Boolean(answers[currentIndex]) || isWritingEssayTask) && (
                            <span
                              className={`sq-answer-counter-badge ${minWordTarget !== null
                                ? metMinWords
                                  ? 'sq-answer-counter-badge--met'
                                  : 'sq-answer-counter-badge--below'
                                : ''
                                }`}
                            >
                              {minWordTarget !== null
                                ? `${wordCounts.words} / ${minWordTarget}+ words • ${wordCounts.chars} chars`
                                : `${wordCounts.words} words • ${wordCounts.chars} chars`}
                            </span>
                          )}
                        </div>

                        {/* Quick Symbol Insert Bar (STEM/Math auto-shown, or toggled manually) */}
                        {showSingleSymbolBar && renderQuickSymbolToolbar(currentIndex, currentQuestionDomain.domain)}

                        <textarea
                          ref={(el) => {
                            structuredTextareaRefs.current[singleKey] = el;
                          }}
                          className={`sq-text-answer-area ${isWritingEssayTask ? 'sq-text-answer-area--writing' : ''}`}
                          dir="auto"
                          placeholder={
                            isWritingEssayTask
                              ? `Write your structured response here${minWordTarget ? ` (at least ${minWordTarget} words)` : ''}...`
                              : currentQuestionDomain.isChemistry
                                ? 'Type your final answer, chemical equation, or calculation steps here...'
                                : showMathMetaAndPreview
                                  ? 'Type your final answer, math expression, or working steps here...'
                                  : 'Type your answer, analysis, or explanation here...'
                          }
                          value={rawAnsStr}
                          onChange={(e) => handleTextAnswerChange(e.target.value)}
                          rows={isWritingEssayTask ? 14 : 5}
                          spellCheck={false}
                          autoCorrect="off"
                          autoCapitalize="none"
                        />

                        <div className="sq-answer-meta-bar">
                          <span>Auto-saved continuously{isWritingEssayTask ? '' : ' • Press Tab to navigate'}</span>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                            {!isWritingEssayTask && renderMathHelperToggleButton(currentIndex, showSingleSymbolBar)}
                            <span>
                              {isWritingEssayTask
                                ? minWordTarget
                                  ? `Target length: ${minWordTarget}+ words`
                                  : 'Plain academic English'
                                : showMathMetaAndPreview
                                  ? 'LaTeX math supported with $...$'
                                  : 'Plain academic English'}
                            </span>
                          </div>
                        </div>

                        {showMathMetaAndPreview && rawAnsStr.trim() && (
                          <div className="sq-answer-preview-card">
                            <div className="sq-answer-preview-header">
                              <span>👁️</span>
                              <span>Live Response & Formula Preview</span>
                            </div>
                            <ExamMathText content={rawAnsStr} />
                          </div>
                        )}
                      </div>
                    );
                  })()
                )}
              </div>
            </div>

            {/* Bottom Actions Row */}
            <div className="sq-q-nav-actions" style={{ marginTop: 24 }}>
              <button
                type="button"
                className="sq-btn sq-btn-secondary"
                disabled={currentIndex === 0}
                onClick={() => setCurrentIndex((prev) => Math.max(0, prev - 1))}
              >
                ← Previous
              </button>

              <button
                type="button"
                className={`sq-btn sq-btn-flag ${flaggedIndices.has(currentIndex) ? 'sq-btn-flag--active' : ''}`}
                onClick={handleToggleFlag}
              >
                {flaggedIndices.has(currentIndex) ? '⭐ Flagged for Review' : '☆ Flag Question'}
              </button>

              <button
                type="button"
                className="sq-btn sq-btn-primary"
                onClick={() => {
                  if (currentIndex < questions.length - 1) {
                    setCurrentIndex((prev) => prev + 1);
                  } else {
                    setShowSubmitModal(true);
                  }
                }}
              >
                {currentIndex === questions.length - 1 ? 'Review & Submit →' : 'Next Question →'}
              </button>
            </div>
          </div>
        </section>

        {/* Right Sidebar: Question Matrix Navigator */}
        <aside className="sq-sidebar-panel">
          <div className="sq-navigator-card">
            <h3 className="sq-nav-card-title">Question Navigator</h3>
            <p className="sq-nav-card-subtitle">
              {quizStats.answeredItems} of {quizStats.totalItems} Items Answered
            </p>

            <div className="sq-nav-matrix-grid">
              {questions.map((_, idx) => {
                const isAnswered = isQuestionAnswered(idx);
                const isCurrent = currentIndex === idx;
                const isFlagged = flaggedIndices.has(idx);

                return (
                  <button
                    key={idx}
                    type="button"
                    className={`sq-matrix-cell ${isCurrent ? 'sq-matrix-cell--current' : ''} ${isAnswered ? 'sq-matrix-cell--answered' : ''} ${isFlagged ? 'sq-matrix-cell--flagged' : ''}`}
                    onClick={() => setCurrentIndex(idx)}
                    title={`Jump to Question ${idx + 1}`}
                  >
                    {idx + 1}
                    {isFlagged && <span className="matrix-flag-dot">★</span>}
                  </button>
                );
              })}
            </div>

            {/* Matrix Legend */}
            <div className="sq-matrix-legend">
              <div className="legend-item"><span className="legend-box answered" /> Answered</div>
              <div className="legend-item"><span className="legend-box flagged" /> Flagged</div>
              <div className="legend-item"><span className="legend-box unanswered" /> Unanswered</div>
            </div>
          </div>

          {/* ─── Question Context & Quick Response Card (Under Question Navigator) ─── */}
          {(() => {
            const hasSidebarTable = Boolean(currentTable && currentTable.rows && currentTable.rows.length > 0);
            if (!currentQuestion || (!isCurrentMcq && !hasSidebarTable)) return null;

            return (
              <div className="sq-sidebar-context-card animate-fade-in">
                <div className="sq-sidebar-context-header">
                  <div className="sq-sidebar-context-title-group">
                    <span className="sq-sidebar-context-pin">📌</span>
                    <strong className="sq-sidebar-context-title">
                      Question {currentIndex + 1}
                    </strong>
                    <span className="sq-sidebar-context-marks">
                      [{currentQuestion.marks || 1}m]
                    </span>
                  </div>
                  <div className="sq-sidebar-context-actions">
                    <button
                      type="button"
                      className="sq-sidebar-context-btn"
                      onClick={handleScrollToQuestionStem}
                      title="Scroll to active question prompt & choices"
                    >
                      ⬇️ Focus
                    </button>
                  </div>
                </div>

                <div className="sq-sidebar-context-body">
                  {promptText.trim() && (
                    <div className="sq-sidebar-stem-snippet">
                      <ExamMathText content={promptText} />
                    </div>
                  )}

                  {/* 1. Quick MCQ / Multiple Select Choices */}
                  {isCurrentMcq && currentQuestion.options && (
                    <div className="sq-sidebar-choices-snippet">
                      <div className="sq-sidebar-section-label">
                        {isMultiSelect ? '☑ Multiple Select Choices:' : 'Quick Choices:'}
                      </div>
                      {currentQuestion.options.map((opt, oIdx) => {
                        const { displayLetter, isSelected, isArabicQ } = getMcqChoiceDisplayState(
                          currentQuestion,
                          answers[currentIndex],
                          oIdx,
                          isMultiSelect
                        );
                        const sideOptImgUrl = resolveOptionDiagramUrl(currentQuestion, oIdx, opt);
                        const cleanedSideText = cleanOptionText(stripInlineMarkdownImage(opt), oIdx);
                        return (
                          <button
                            key={oIdx}
                            type="button"
                            className={`sq-sidebar-choice-btn ${isSelected ? 'is-selected' : ''} ${isArabicQ ? 'is-arabic' : ''}`}
                            onClick={() => handleSelectOption(oIdx)}
                            disabled={isSubmitted}
                            aria-pressed={isSelected}
                            dir={isArabicQ ? 'rtl' : 'auto'}
                            style={sideOptImgUrl ? { alignItems: 'center', flexWrap: 'wrap' } : undefined}
                          >
                            <span
                              className={`sq-sidebar-choice-letter ${isMultiSelect ? 'is-multiselect' : ''}`}
                            >
                              {isMultiSelect ? (isSelected ? '✓' : displayLetter) : displayLetter}
                            </span>
                            <span className="sq-sidebar-choice-text">
                              {cleanedSideText ? (
                                <ExamMathText content={cleanedSideText} />
                              ) : sideOptImgUrl ? (
                                <span>Option {displayLetter}</span>
                              ) : null}
                            </span>
                            {sideOptImgUrl && (
                              <img
                                src={sideOptImgUrl}
                                alt={`Option ${displayLetter}`}
                                style={{
                                  maxHeight: '52px',
                                  maxWidth: '90px',
                                  objectFit: 'contain',
                                  background: '#ffffff',
                                  borderRadius: '4px',
                                  border: '1px solid var(--color-border)',
                                  marginLeft: 'auto',
                                }}
                              />
                            )}
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {/* 2. Interactive Matching / Classification Table */}
                  {hasSidebarTable && currentTable && (
                    <div className="sq-sidebar-table-snippet">
                      <div className="sq-sidebar-table-head">
                        <div className="sq-sidebar-section-label">
                          📊 Classification Table:
                        </div>
                        <div className="sq-sidebar-table-meta">
                          <span className="sq-sidebar-table-count">
                            {Object.keys(currentTableSelections).length}/{currentTable.rows.length}
                          </span>
                          {Object.keys(currentTableSelections).length > 0 && !isSubmitted && (
                            <button
                              type="button"
                              className="sq-sidebar-reset-btn"
                              onClick={handleClearTable}
                            >
                              Reset
                            </button>
                          )}
                        </div>
                      </div>

                      {currentTable.rows.map((row, ri) => {
                        const selectedCol = currentTableSelections[row.label];
                        return (
                          <div
                            key={ri}
                            className={`sq-sidebar-table-row ${selectedCol ? 'is-answered' : ''}`}
                          >
                            <div className="sq-sidebar-table-row-label">
                              <span className="sq-sidebar-table-row-num">{ri + 1}.</span>
                              <ExamMathText content={row.label} />
                            </div>
                            <div className="sq-sidebar-table-options">
                              {currentTable.headerCells.slice(1).map((colName, ci) => {
                                const isSelected = selectedCol === colName;
                                return (
                                  <button
                                    key={ci}
                                    type="button"
                                    onClick={() => handleTableSelectCell(row.label, colName)}
                                    disabled={isSubmitted}
                                    aria-pressed={isSelected}
                                    className={`sq-sidebar-table-col-btn ${isSelected ? 'is-active' : ''}`}
                                    title={`Select "${colName}" for statement ${ri + 1}`}
                                  >
                                    {isSelected && <span className="sq-sidebar-check-mark">✓</span>}
                                    <span>{colName}</span>
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
            );
          })()}
        </aside>
      </main>

      {/* In-App Submit Confirmation Modal (Preserves Window Focus & Fullscreen) */}
      {showSubmitModal && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 99999,
            background: 'rgba(15, 23, 42, 0.85)',
            backdropFilter: 'blur(8px)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '16px',
          }}
          {...submitModalDismiss}
        >
          <div
            style={{
              background: 'var(--color-surface, #1e293b)',
              border: '1.5px solid var(--color-border, rgba(255, 255, 255, 0.15))',
              borderRadius: '20px',
              maxWidth: '440px',
              width: '100%',
              padding: '24px',
              boxShadow: '0 25px 50px -12px rgba(0, 0, 0, 0.5)',
              textAlign: 'center',
              color: 'var(--color-text-primary, #ffffff)',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ fontSize: '2.5rem', marginBottom: '12px' }}>📝</div>
            <h3 style={{ fontSize: '1.25rem', fontWeight: 800, margin: '0 0 8px' }}>
              Submit Examination?
            </h3>
            <p style={{ fontSize: '0.875rem', color: 'var(--color-text-secondary, #94a3b8)', margin: '0 0 16px' }}>
              Are you ready to submit your exam? Your responses will be evaluated against the mark scheme.
            </p>

            {/* Answered vs Unanswered summary */}
            <div
              style={{
                background: quizStats.unansweredItems > 0 ? 'rgba(239, 68, 68, 0.12)' : 'rgba(16, 185, 129, 0.12)',
                border: `1px solid ${quizStats.unansweredItems > 0 ? 'rgba(239, 68, 68, 0.3)' : 'rgba(16, 185, 129, 0.3)'}`,
                borderRadius: '12px',
                padding: '10px 14px',
                marginBottom: '20px',
                fontSize: '0.8125rem',
                display: 'flex',
                justifyContent: 'space-around',
              }}
            >
              <div>
                <span style={{ color: 'var(--color-text-secondary, #94a3b8)' }}>Answered:</span>{' '}
                <strong style={{ color: '#10b981' }}>{quizStats.answeredItems}</strong>
              </div>
              <div>
                <span style={{ color: 'var(--color-text-secondary, #94a3b8)' }}>Unanswered:</span>{' '}
                <strong style={{ color: quizStats.unansweredItems > 0 ? '#ef4444' : '#10b981' }}>{quizStats.unansweredItems}</strong>
              </div>
            </div>

            <div style={{ display: 'flex', gap: '10px', justifyContent: 'center' }}>
              <button
                type="button"
                className="sq-btn sq-btn-secondary"
                style={{ flex: 1, padding: '10px 16px', fontWeight: 700 }}
                onClick={() => setShowSubmitModal(false)}
              >
                Continue Exam
              </button>
              <button
                type="button"
                className="sq-btn sq-btn-finish"
                style={{ flex: 1, padding: '10px 16px', fontWeight: 800 }}
                onClick={() => {
                  handleSubmitExam();
                }}
              >
                🚀 Confirm & Submit
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Guarded Mid-Exam Emergency Save & Exit Confirmation Modal */}
      {!hideEmergencyExamButton && showEmergencyExitModal && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 99999,
            background: 'rgba(15, 23, 42, 0.88)',
            backdropFilter: 'blur(8px)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '16px',
          }}
          {...emergencyModalDismiss}
        >
          <div
            style={{
              background: 'var(--color-surface, #1e293b)',
              border: '2px solid rgba(245, 158, 11, 0.5)',
              borderRadius: '20px',
              maxWidth: '480px',
              width: '100%',
              padding: '24px',
              boxShadow: '0 25px 50px -12px rgba(0, 0, 0, 0.65)',
              textAlign: 'left',
              color: 'var(--color-text-primary, #ffffff)',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px', marginBottom: '12px' }}>
              <div style={{ fontSize: '2rem' }}>⚠️</div>
              <div>
                <h3 style={{ fontSize: '1.15rem', fontWeight: 800, margin: 0, color: '#fbbf24' }}>
                  Emergency Save & Exit
                </h3>
                <div style={{ fontSize: '0.75rem', color: 'var(--color-text-secondary, #94a3b8)', marginTop: '2px' }}>
                  AES-256-GCM Sealed Air-Gapped Hand-In
                </div>
              </div>
            </div>

            <p style={{ fontSize: '0.84rem', color: 'var(--color-text-secondary, #cbd5e1)', lineHeight: 1.55, margin: '0 0 14px' }}>
              Are you sure you want to emergency save? Use this <strong>ONLY</strong> if your device battery is dying, school Wi-Fi has permanently dropped, or the invigilator instructed a room evacuation. Your current answers ({quizStats.answeredItems}/{quizStats.totalItems} answered) will be downloaded as a sealed <code>.exam</code> file.
            </p>

            <div style={{ marginBottom: '18px' }}>
              <label
                htmlFor="sq-emergency-reason"
                style={{ display: 'block', fontSize: '0.75rem', fontWeight: 700, color: '#94a3b8', marginBottom: '6px' }}
              >
                Reason for Emergency Save:
              </label>
              <select
                id="sq-emergency-reason"
                value={emergencyExitReason}
                onChange={(e) => setEmergencyExitReason(e.target.value)}
                style={{
                  width: '100%',
                  background: 'rgba(15, 23, 42, 0.6)',
                  border: '1px solid rgba(255, 255, 255, 0.2)',
                  borderRadius: '10px',
                  padding: '10px 12px',
                  color: '#ffffff',
                  fontSize: '0.84rem',
                  fontWeight: 600,
                }}
              >
                <option value="Wi-Fi outage / Network unreachable">Wi-Fi outage / Network unreachable</option>
                <option value="Critical battery / Device power failure">Critical battery / Device power failure</option>
                <option value="Invigilator room evacuation / Hardware swap">Invigilator room evacuation / Hardware swap</option>
              </select>
            </div>

            <div style={{ display: 'flex', gap: '10px', justifyContent: 'flex-end' }}>
              <button
                type="button"
                className="sq-btn sq-btn-secondary"
                style={{ flex: 1, padding: '10px 14px', fontWeight: 700 }}
                onClick={() => setShowEmergencyExitModal(false)}
              >
                Cancel (Return to Exam)
              </button>
              <button
                type="button"
                className="sq-btn"
                style={{
                  flex: 1.3,
                  padding: '10px 16px',
                  fontWeight: 800,
                  background: 'linear-gradient(135deg, #f59e0b, #d97706)',
                  color: '#ffffff',
                  border: 'none',
                  borderRadius: '10px',
                  cursor: 'pointer',
                }}
                onClick={() => {
                  handleEmergencySaveAndExit();
                }}
              >
                📥 Seal & Download (.exam)
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Zoom Modal */}
      {zoomedImage && (
        <div className="sq-zoom-modal-backdrop" {...zoomModalDismiss}>
          <div
            className="sq-zoom-modal-content"
            onClick={(e) => e.stopPropagation()}
            style={{ position: 'relative', overflow: 'hidden' }}
          >
            <img
              src={zoomedImage}
              alt="Zoomed diagram"
              className="sq-zoomed-img"
              draggable={false}
              onContextMenu={(e) => { if (securityEnabled) e.preventDefault(); }}
            />
            {securityEnabled && enableWatermark && (
              <CandidateWatermark
                candidateName={candidateName}
                candidateNumber={candidateNumber}
                candidateClass={candidateClass}
                quizCode={resolvedQuizCode}
                sessionHash={sessionHash}
                variant="modal"
              />
            )}
            <button className="sq-zoom-close-btn" onClick={() => setZoomedImage(null)} style={{ zIndex: 30 }}>✕ Close</button>
          </div>
        </div>
      )}

      {/* Cambridge Chemistry Reference Sheet & Periodic Table Drawer */}
      <PeriodicTableDrawer
        isOpen={showPeriodicTable}
        onClose={() => setShowPeriodicTable(false)}
      />

      {/* On-Screen Calculator Modal */}
      <ScientificCalculatorModal
        isOpen={showCalculator}
        onClose={() => setShowCalculator(false)}
        mode={calculatorType || 'scientific'}
      />

      {/* Teacher Reference Materials & Attachments Modal */}
      <ExamAttachmentModal
        isOpen={showAttachmentModal}
        onClose={() => setShowAttachmentModal(false)}
        attachments={examAttachments}
      />

      {/* Digital Scratchpad & Rough Sheet Modal */}
      <ExamScratchpadModal
        isOpen={showScratchpad}
        onClose={() => setShowScratchpad(false)}
        storageKey={`exam_scratchpad_${resolvedQuizCode || 'session'}`}
      />

      {/* Cambridge Insert / Resource Booklet Drawer */}
      <ResourceBookletDrawer
        isOpen={showResourceBooklet}
        onClose={() => {
          setShowResourceBooklet(false);
          setActiveBookletResourceRef(null);
        }}
        questions={questions}
        resources={bookletResources}
        activeResourceRef={activeBookletResourceRef || currentQuestionBookletTrigger?.refId || null}
        subject={headerConfig?.subject || 'Assessment'}
        title={`${title} : Resource Booklet`}
      />

      {/* 🚨 Fullscreen Exam Lockdown Overlay (Requires Teacher / Invigilator PIN or Final Auto-Submit) */}
      {(isLockedByProctor || isFinalSecurityLock) && hasStarted && (!isSubmitted || isFinalSecurityLock) && !showFinalReceipt && (
        <div className="sq-lockdown-overlay animate-fade-in">
          <div
            className={`sq-lockdown-card sq-lockdown-card--${lockPresentation.variant} animate-scale-up`}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="sq-lockdown-icon-wrap">
              <span className="sq-lockdown-pulse-ring" />
              <span className="sq-lockdown-icon">{lockPresentation.icon}</span>
            </div>

            <h2 className="sq-lockdown-title">
              {lockPresentation.title}
            </h2>
            <p className="sq-lockdown-subtitle">
              {isFinalSecurityLock
                ? 'The maximum allowed integrity strikes have been exceeded. This examination session has been permanently locked and automatically submitted.'
                : (activeLockedTier?.studentNotice || 'An unauthorized action was detected. This assessment has been temporarily locked to maintain exam integrity.')}
            </p>

            {/* Horizontal Step Progression Bar */}
            <div className="sq-lockdown-stepper-wrap">
              <div className="sq-lockdown-stepper">
                {lockPresentation.steps.map((step) => (
                  <div
                    key={step.strike}
                    className={`sq-lockdown-step sq-lockdown-step--${step.status}`}
                  >
                    <span className="sq-lockdown-step-strike">
                      {step.status === 'completed' ? `✓ Strike ${step.strike}` : `Strike ${step.strike}`}
                    </span>
                    <span className="sq-lockdown-step-label">{step.shortLabel}</span>
                  </div>
                ))}
              </div>
              <div className="sq-lockdown-remaining-pill">
                {lockPresentation.strikesRemaining > 0
                  ? `${lockPresentation.strikesRemaining} strike${lockPresentation.strikesRemaining > 1 ? 's' : ''} remaining before automatic submission`
                  : 'Final security tier enforced'}
              </div>
            </div>

            {/* Incident Details Card */}
            <div className="sq-lockdown-details-box">
              <div className="sq-lockdown-row">
                <span className="sq-ld-lbl">Violation Event:</span>
                <span className="sq-ld-val text-danger">{lockPresentation.cleanViolationEvent}</span>
              </div>
              <div className="sq-lockdown-row">
                <span className="sq-ld-lbl">Detected At:</span>
                <span className="sq-ld-val">{formatProctorTimestamp(lockTime || new Date().toISOString())}</span>
              </div>
              <div className="sq-lockdown-row">
                <span className="sq-ld-lbl">Integrity Strikes:</span>
                <span className="sq-ld-val" style={{ color: 'var(--ld-accent)', fontWeight: 800 }}>
                  Strike {strikeCount} of {lockPresentation.finalStrikeCount} {activeLockedTier?.name ? `(${activeLockedTier.name})` : ''}
                </span>
              </div>
              {totalPenaltySeconds > 0 && (
                <div className="sq-lockdown-row">
                  <span className="sq-ld-lbl">Time Deducted:</span>
                  <span className="sq-ld-val text-danger" style={{ fontWeight: 800 }}>
                    -{Math.round(totalPenaltySeconds / 60)} min penalty
                  </span>
                </div>
              )}
              {isExamMode && !isFinalSecurityLock && (
                <div className="sq-lockdown-row">
                  <span className="sq-ld-lbl">Remaining Time:</span>
                  <span className="sq-ld-val" style={{ fontFamily: 'monospace', fontWeight: 800 }}>
                    ⏱️ {formatTimer(timeLeft)}
                  </span>
                </div>
              )}
            </div>

            {/* If Final Auto-Submit, show Irreversible Notice & Submission Receipt Button */}
            {isFinalSecurityLock ? (
              <div className="sq-lockdown-form" style={{ textAlign: 'center' }}>
                <div style={{
                  padding: '12px 16px',
                  borderRadius: '10px',
                  background: 'rgba(239, 68, 68, 0.08)',
                  border: '1px solid rgba(239, 68, 68, 0.25)',
                  color: 'var(--color-text-secondary)',
                  fontSize: '0.875rem',
                  marginBottom: '14px',
                  lineHeight: 1.5,
                }}>
                  🔒 Responses have been locked and submitted to the invigilator cockpit. No further modifications can be made.
                </div>
                <button
                  type="button"
                  className="sq-btn sq-btn-primary"
                  style={{ width: '100%', padding: '12px 20px', fontWeight: 800 }}
                  onClick={() => setShowFinalReceipt(true)}
                  disabled={!isSubmitted && !completedSubmission}
                >
                  {isSubmitted || completedSubmission ? '📄 View Submission Receipt' : '⏳ Finalizing Submission to Cloud...'}
                </button>
              </div>
            ) : (
              /* Invigilator PIN Input Gate (Non-Form + Solution 3 Bullet State Masking) */
              <div className="sq-lockdown-form" role="region" aria-label="Proctor Unlock Gate">
                <div className="sq-ld-form-header">
                  <span className="sq-ld-key-icon">🔑</span>
                  <span>Proctor / Teacher Unlock Gate</span>
                </div>
                <p className="sq-ld-form-desc">
                  Please raise your hand and notify your teacher or invigilator to enter the authorization PIN.
                </p>

                <div className="sq-ld-input-row">
                  <input
                    type="text"
                    name="exam_resume_token"
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    data-lpignore="true"
                    data-1p-ignore="true"
                    data-form-type="other"
                    className={`sq-ld-pin-input ${pinError ? 'sq-ld-input--error animate-shake' : ''}`}
                    value={'•'.repeat(pinInput.length)}
                    onChange={(e) => {
                      setPinInput(applyMaskedPinInput(e.target.value, pinInput, 20));
                      if (pinError) setPinError(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleUnlockWithPin();
                      }
                    }}
                    placeholder="Enter Teacher PIN"
                    maxLength={20}
                    autoFocus
                    disabled={isUnlocking}
                  />
                  <button
                    type="button"
                    onClick={() => handleUnlockWithPin()}
                    className="sq-btn sq-ld-unlock-btn"
                    disabled={isUnlocking || !pinInput.trim()}
                  >
                    {isUnlocking ? 'Unlocking...' : '🔓 Unlock Exam'}
                  </button>
                </div>

                {pinError && (
                  <div className="sq-ld-error-msg animate-fade-in">
                    {pinError}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* 🛡️ Secure Fullscreen Recovery Overlay (Grace Period or Standard Required Overlay) */}
      {!isLockedByProctor && hasStarted && !isSubmitted && !isGrading && isExamMode && securityEnabled && !isFullscreenActive && (
        <div
          className="sq-lockdown-overlay animate-fade-in"
          onClick={handleResumeFullscreen}
          role="button"
          tabIndex={0}
          aria-label="Click anywhere to return to fullscreen exam"
          style={{ backdropFilter: 'blur(12px)', zIndex: 9999, cursor: 'pointer' }}
        >
          <div
            className="sq-lockdown-card animate-scale-up"
            onClick={handleResumeFullscreen}
            style={{ maxWidth: '500px', textAlign: 'center' }}
          >
            <div
              className="sq-lockdown-icon-wrap"
              style={{
                background: isFullscreenGraceActive ? 'rgba(239, 68, 68, 0.18)' : 'rgba(59, 130, 246, 0.15)',
                borderColor: isFullscreenGraceActive ? 'rgba(239, 68, 68, 0.45)' : 'rgba(59, 130, 246, 0.3)',
              }}
            >
              <span className="sq-lockdown-icon">{isFullscreenGraceActive ? '⏱️' : '🛡️'}</span>
            </div>

            <h2
              className="sq-lockdown-title"
              style={{ color: isFullscreenGraceActive ? '#f87171' : 'var(--color-primary-400, #38bdf8)' }}
            >
              {isFullscreenGraceActive ? 'FULLSCREEN REQUIRED (FIRST WARNING)' : 'FULLSCREEN MODE REQUIRED'}
            </h2>

            {isFullscreenGraceActive && (
              <div
                style={{
                  margin: '14px auto 10px',
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <div
                  style={{
                    width: '96px',
                    height: '96px',
                    borderRadius: '50%',
                    background: 'radial-gradient(circle, rgba(239, 68, 68, 0.3) 0%, rgba(220, 38, 38, 0.1) 70%)',
                    border: '3px solid #ef4444',
                    boxShadow: '0 0 25px rgba(239, 68, 68, 0.5)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    animation: 'pulse 1s ease-in-out infinite',
                  }}
                >
                  <span
                    style={{
                      fontSize: '3.5rem',
                      fontWeight: 900,
                      lineHeight: 1,
                      color: '#f87171',
                      fontFamily: 'monospace',
                      textShadow: '0 0 16px rgba(239, 68, 68, 0.65)',
                    }}
                  >
                    {fullscreenGraceSecondsLeft}
                  </span>
                </div>
                <span
                  style={{
                    marginTop: '8px',
                    fontSize: '0.85rem',
                    fontWeight: 800,
                    textTransform: 'uppercase',
                    letterSpacing: '0.08em',
                    color: '#fca5a5',
                  }}
                >
                  Seconds Until Exam Locks
                </span>
              </div>
            )}

            <p className="sq-lockdown-subtitle">
              {isFullscreenGraceActive
                ? 'You exited fullscreen view. You have 5 seconds to return before your exam is locked for invigilator PIN verification.'
                : 'To preserve examination integrity, this formal exam must be completed in dedicated fullscreen view.'}
            </p>

            <div className="sq-lockdown-details-box" style={{ textAlign: 'left', margin: '16px 0' }}>
              <div className="sq-lockdown-row">
                <span className="sq-ld-lbl">Assessment:</span>
                <span className="sq-ld-val">{title}</span>
              </div>
              <div className="sq-lockdown-row">
                <span className="sq-ld-lbl">Candidate:</span>
                <span className="sq-ld-val">{candidateName || 'Registered Candidate'}</span>
              </div>
              <div className="sq-lockdown-row">
                <span className="sq-ld-lbl">Remaining Time:</span>
                <span className="sq-ld-val" style={{ fontFamily: 'monospace', fontWeight: 800 }}>
                  ⏱️ {formatTimer(timeLeft)}
                </span>
              </div>
            </div>

            <button
              type="button"
              onClick={handleResumeFullscreen}
              className="sq-btn sq-btn--primary"
              style={{
                width: '100%',
                padding: '14px 20px',
                fontSize: '1rem',
                fontWeight: 800,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '8px',
                borderRadius: 'var(--radius-md)',
                background: isFullscreenGraceActive ? 'linear-gradient(135deg, #ef4444, #dc2626)' : undefined,
                boxShadow: isFullscreenGraceActive
                  ? '0 4px 14px rgba(239, 68, 68, 0.45)'
                  : '0 4px 14px rgba(59, 130, 246, 0.35)',
              }}
            >
              <span>🖥️</span>
              <span>
                {isFullscreenGraceActive
                  ? `Return to Fullscreen Now (${fullscreenGraceSecondsLeft}s)`
                  : 'Return to Fullscreen Exam'}
              </span>
            </button>
            <p style={{ marginTop: '12px', fontSize: '0.85rem', color: 'rgba(255, 255, 255, 0.7)' }}>
              💡 Press <kbd style={{ padding: '2px 6px', background: 'rgba(255,255,255,0.15)', borderRadius: '4px', fontWeight: 700 }}>Enter</kbd>, <kbd style={{ padding: '2px 6px', background: 'rgba(255,255,255,0.15)', borderRadius: '4px', fontWeight: 700 }}>F11</kbd> or click anywhere to resume
            </p>
          </div>
        </div>
      )}

      {/* Mobile/Header Question Navigator Modal */}
      {showMobileNav && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 99999,
            background: 'rgba(15, 23, 42, 0.85)',
            backdropFilter: 'blur(8px)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '16px',
          }}
          {...mobileNavDismiss}
        >
          <div
            style={{
              background: 'var(--color-surface, #1e293b)',
              border: '1.5px solid var(--color-border, rgba(255, 255, 255, 0.15))',
              borderRadius: '20px',
              maxWidth: '460px',
              width: '100%',
              padding: '24px',
              boxShadow: '0 25px 50px -12px rgba(0, 0, 0, 0.5)',
              color: 'var(--color-text-primary, #ffffff)',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
              <div>
                <h3 className="sq-nav-card-title" style={{ fontSize: '1.125rem', margin: 0 }}>Question Navigator</h3>
                <p className="sq-nav-card-subtitle" style={{ margin: '4px 0 0' }}>
                  {quizStats.answeredItems} of {quizStats.totalItems} Items Answered
                </p>
              </div>
              <button
                type="button"
                className="sq-alert-dismiss"
                onClick={() => setShowMobileNav(false)}
                style={{ fontSize: '1.25rem', cursor: 'pointer', color: 'var(--color-text-secondary)' }}
              >
                ✕
              </button>
            </div>

            <div className="sq-nav-matrix-grid" style={{ maxHeight: '55vh', overflowY: 'auto' }}>
              {questions.map((_, idx) => {
                const isAnswered = isQuestionAnswered(idx);
                const isCurrent = currentIndex === idx;
                const isFlagged = flaggedIndices.has(idx);

                return (
                  <button
                    key={idx}
                    type="button"
                    className={`sq-matrix-cell ${isCurrent ? 'sq-matrix-cell--current' : ''} ${isAnswered ? 'sq-matrix-cell--answered' : ''} ${isFlagged ? 'sq-matrix-cell--flagged' : ''}`}
                    onClick={() => {
                      setCurrentIndex(idx);
                      setShowMobileNav(false);
                    }}
                    title={`Jump to Question ${idx + 1}`}
                  >
                    {idx + 1}
                    {isFlagged && <span className="matrix-flag-dot">★</span>}
                  </button>
                );
              })}
            </div>

            <div className="sq-matrix-legend" style={{ marginTop: '14px' }}>
              <div className="legend-item"><span className="legend-box answered" /> Answered</div>
              <div className="legend-item"><span className="legend-box flagged" /> Flagged</div>
              <div className="legend-item"><span className="legend-box unanswered" /> Unanswered</div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
