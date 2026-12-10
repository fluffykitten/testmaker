// ─── Deterministic Fast-Grading Service ─────────────────────────────────────────
// Evaluates exact chemical formulas, numerical calculations, units, single keywords,
// and tick-box classifications without requiring external AI API calls.

import { expandFormulaSearch } from '../lib/formulaSearch.ts';
import { chooseRegradeMarks, resolveStoredAnswer } from '../lib/examSubmissionGuards.ts';
import {
  extractDataTableBlankTargets,
  findTableCompletionSubIndex,
  hasBlankDataTableCells,
  parseTableCellAnswers,
} from '../lib/dataTableUtils.ts';
import { hasInlineGaps, parseGapSegments } from '../lib/inlineGapParser.ts';
import { hasAnyOptionDiagrams, stripInlineMarkdownImage } from '../utils/questionDiagramUtils.ts';
import { roundMark } from '../utils/markFormatUtils.ts';
import type { Question } from '../types/database';
import type { StudentSubmission, QuestionSubmissionResult } from './quizSubmissionService';

export interface DeterministicGradeResult {
  isHandled: boolean;          // true if evaluation was confidently performed deterministically
  earnedMarks: number;
  maxMarks: number;
  isCorrect: boolean;
  matchType?: 'formula' | 'numeric' | 'keyword' | 'matrix' | 'mcq' | 'unhandled';
  feedback: string;
  matchedCriteria?: string[];
  acceptedAnswers?: string[];
}

// ─── 1. Chemical Formula Normalization & Equivalence ──────────────────────────

const UNICODE_SUBSCRIPT_MAP: Record<string, string> = {
  '₀': '0', '₁': '1', '₂': '2', '₃': '3', '₄': '4',
  '₅': '5', '₆': '6', '₇': '7', '₈': '8', '₉': '9',
  '⁺': '+', '⁻': '-',
};

// ─── Arabic Language Normalization & Mapping ──────────────────────────────────

export const EASTERN_ARABIC_DIGIT_MAP: Record<string, string> = {
  '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4',
  '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9',
};

export const ARABIC_OPTION_TO_INDEX: Record<string, number> = {
  'أ': 0, 'ا': 0, 'إ': 0, 'آ': 0,
  'ب': 1,
  'ج': 2,
  'د': 3,
  'هـ': 4, 'ه': 4,
  'و': 5,
};

export const ARABIC_OPTION_LETTERS = ['أ', 'ب', 'ج', 'د', 'هـ', 'و'];

const ARABIC_SCRIPT_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
const ARABIC_BASE_LETTERS_G_RE = /[\u0621-\u064A\u066E-\u066F\u0671-\u06D3\u06FA-\u06FF\uFB50-\uFDFF\uFE70-\uFEFF]/g;
const LATIN_LETTERS_G_RE = /[A-Za-z\u00C0-\u024F]/g;

/**
 * Checks if a string contains any Arabic Unicode characters (used for grading normalization).
 */
export function isArabicText(str: string): boolean {
  if (!str) return false;
  return ARABIC_SCRIPT_RE.test(str);
}

/**
 * Alias for checking presence of any Arabic-script character in a text fragment.
 */
export function hasArabicCharacters(str: string): boolean {
  return isArabicText(str);
}

/**
 * Determines whether a string / paragraph is *dominantly* written in Arabic
 * (so RTL base direction + Arabic display typography should apply to the whole container).
 * Mixed Indonesian/English text that embeds a quoted Arabic word, phrase, or short verse
 * returns `false`, preserving LTR base order while letting `<bdi dir="rtl">` isolate Arabic runs.
 */
export function isDominantlyArabicText(str: string): boolean {
  if (!str) return false;
  const cleaned = str
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\|[-:\s|]+\|/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ');
  const arabicMatches = cleaned.match(ARABIC_BASE_LETTERS_G_RE);
  if (!arabicMatches || arabicMatches.length === 0) return false;
  const latinMatches = cleaned.match(LATIN_LETTERS_G_RE);
  const arabicCount = arabicMatches.length;
  const latinCount = latinMatches ? latinMatches.length : 0;
  if (latinCount === 0) return true;
  return arabicCount / (arabicCount + latinCount) >= 0.6;
}

/**
 * Normalizes Arabic text by converting Eastern digits, stripping tashkeel/diacritics,
 * and normalizing Alef, Taa Marbuta, and Alif Maqsura variants for resilient academic grading.
 */
export function normalizeArabicText(input: string): string {
  if (!input) return '';
  let str = input.trim();
  // 1. Convert Eastern Arabic numerals (٠-٩) to standard ASCII numerals (0-9)
  str = str.replace(/[٠-٩]/g, (ch) => EASTERN_ARABIC_DIGIT_MAP[ch] || ch);
  // 2. Remove Arabic diacritics / tashkeel (fathah, dammah, kasrah, sukun, shaddah, tanween, dagger alif, etc.)
  str = str.replace(/[\u064B-\u065F\u0670\u0617-\u061A]/g, '');
  // 3. Normalize Alef forms (أ, إ, آ, ٱ -> ا)
  str = str.replace(/[أإآٱ]/g, 'ا');
  // 4. Normalize Taa Marbuta (ة -> ه)
  str = str.replace(/ة/g, 'ه');
  // 5. Normalize Alif Maqsura (ى -> ي)
  str = str.replace(/ى/g, 'ي');
  return str;
}


/**
 * Normalizes chemical formulas by removing LaTeX formatting, whitespace, state symbols, and converting unicode subscripts
 */
export function normalizeChemicalFormula(input: string): string {
  if (!input) return '';
  let str = input.trim();

  // Remove LaTeX wrappers: \text{...}, \mathrm{...}, \ce{...}, $, \mathbf{...}
  str = str.replace(/\\[a-zA-Z]+\{([^}]*)\}/g, '$1');
  str = str.replace(/[\$\{\}\\_]/g, '');

  // Convert unicode subscripts
  str = str.split('').map((char) => UNICODE_SUBSCRIPT_MAP[char] || char).join('');

  // Remove standard state symbols at the end or in brackets: (s), (l), (g), (aq), (SOLID), etc.
  str = str.replace(/\((s|l|g|aq|solid|liquid|gas|aqueous)\)/gi, '');

  // Strip spaces and normalize capitalization for formula tokens
  str = str.replace(/\s+/g, '');

  return str;
}

/**
 * Normalizes chemical names for comparison (stripping roman numeral spaces, punctuation)
 */
export function normalizeChemicalName(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .replace(/iii/g, '3')
    .replace(/ii/g, '2')
    .replace(/iv/g, '4')
    .replace(/vi/g, '6')
    .replace(/v/g, '5')
    .replace(/i/g, '1');
}

/**
 * Checks if a student's answer is chemically equivalent to a target formula or chemical name
 */
export function isChemicalEquivalent(studentAnswer: string, targetAnswer: string): boolean {
  if (!studentAnswer || !targetAnswer) return false;

  const cleanStudent = studentAnswer.trim();
  const cleanTarget = targetAnswer.trim();

  // Pure numbers or numeric-with-unit values (e.g. "-1" vs "1", "-5 cm" vs "5 cm")
  // are never chemical formulas/names; they must be evaluated strictly by isNumericEquivalent.
  if (!/[a-zA-Z]/.test(cleanStudent) || !/[a-zA-Z]/.test(cleanTarget)) return false;
  if (parseNumericWithUnit(cleanStudent) !== null || parseNumericWithUnit(cleanTarget) !== null) return false;

  // Direct exact or case-insensitive match
  if (cleanStudent.toLowerCase() === cleanTarget.toLowerCase()) return true;

  // Normalized formula match (e.g. \text{Fe}_2\text{O}_3 vs Fe2O3)
  const normStudentFormula = normalizeChemicalFormula(cleanStudent);
  const normTargetFormula = normalizeChemicalFormula(cleanTarget);
  if (normStudentFormula && normTargetFormula && normStudentFormula.toLowerCase() === normTargetFormula.toLowerCase()) {
    return true;
  }

  // Normalized name match (e.g. Iron(III) oxide vs iron 3 oxide)
  const normStudentName = normalizeChemicalName(cleanStudent);
  const normTargetName = normalizeChemicalName(cleanTarget);
  if (normStudentName && normTargetName && normStudentName === normTargetName) {
    return true;
  }

  // Dictionary synonym lookup via expandFormulaSearch
  const targetExpanded = expandFormulaSearch(cleanTarget);
  const studentExpanded = expandFormulaSearch(cleanStudent);

  const studentNormTokens = studentExpanded.expandedTokens.map((t) => normalizeChemicalFormula(t).toLowerCase());
  const targetNormTokens = targetExpanded.expandedTokens.map((t) => normalizeChemicalFormula(t).toLowerCase());

  if (targetNormTokens.some((t) => studentNormTokens.includes(t) && t.length > 0)) {
    return true;
  }

  return false;
}

// ─── 2. Numerical & Unit Calculation Evaluation ───────────────────────────────

interface ParsedNumeric {
  value: number;
  unit: string;
  hasExponent: boolean;
}

const UNIT_NORMALIZATION_MAP: Record<string, string> = {
  // Volume
  'cm3': 'cm3', 'cm^3': 'cm3', 'cm^{3}': 'cm3', 'ml': 'cm3', 'millilitres': 'cm3', 'milliliters': 'cm3',
  'dm3': 'dm3', 'dm^3': 'dm3', 'dm^{3}': 'dm3', 'l': 'dm3', 'litres': 'dm3', 'liters': 'dm3',
  // Concentration
  'mol/dm3': 'mol/dm3', 'mol/dm^3': 'mol/dm3', 'mol dm^-3': 'mol/dm3', 'mol*dm^-3': 'mol/dm3', 'moldm-3': 'mol/dm3', 'm': 'mol/dm3', 'molar': 'mol/dm3',
  'g/dm3': 'g/dm3', 'g dm^-3': 'g/dm3', 'g/l': 'g/dm3',
  // Mass
  'g': 'g', 'grams': 'g', 'gram': 'g',
  'kg': 'kg', 'kilograms': 'kg', 'kilogram': 'kg',
  'mg': 'mg', 'milligrams': 'mg',
  // Energy
  'kj/mol': 'kj/mol', 'kj mol^-1': 'kj/mol', 'kj/mole': 'kj/mol',
  'j/mol': 'j/mol', 'j mol^-1': 'j/mol',
  'kj': 'kj', 'kilojoules': 'kj',
  'j': 'j', 'joules': 'j',
  // Temperature & Time
  'c': 'c', '°c': 'c', 'degrees c': 'c', 'degrees celsius': 'c',
  'k': 'k', 'kelvin': 'k',
  's': 's', 'sec': 's', 'seconds': 's',
  'min': 'min', 'mins': 'min', 'minutes': 'min',
  // Percentage
  '%': '%', 'percent': '%', 'percentage': '%',
};

export function parseNumericWithUnit(raw: string): ParsedNumeric | null {
  if (!raw) return null;
  // Convert Eastern Arabic numerals (٠-٩) to standard ASCII (0-9)
  let str = raw
    .trim()
    .replace(/[٠-٩]/g, (ch) => EASTERN_ARABIC_DIGIT_MAP[ch] || ch)
    .replace(/[\$\{\}]/g, '') // strip LaTeX math delimiters and curly braces
    .replace(/\\,/g, '')      // strip LaTeX thin space (e.g. 100\,000 -> 100000)
    .replace(/,/g, '')        // strip thousands commas
    .replace(/\\times\b/g, 'x'); // normalize \times to x

  // Match: optional sign (+/-), number (integer/float/scientific notation like 2.5e-3 or 2.5 x 10^-3), optional unit
  const match = str.match(/^([+-]?\d*(?:\.\d+)?(?:[eE][+-]?\d+)?)\s*(?:x\s*10\^?\{?([+-]?\d+)\}?)?\s*(.*)$/i);
  if (!match) return null;

  let baseNum = parseFloat(match[1]);
  if (isNaN(baseNum)) return null;

  // Handle explicit x 10^N notation
  if (match[2]) {
    const exp = parseInt(match[2], 10);
    if (!isNaN(exp)) {
      baseNum = baseNum * Math.pow(10, exp);
    }
  }

  let rawUnit = (match[3] || '').trim().toLowerCase();
  // Strip LaTeX wrapping in units
  rawUnit = rawUnit.replace(/\\[a-zA-Z]+\{([^}]*)\}/g, '$1').replace(/[\$\{\}]/g, '').trim();

  const normUnit = UNIT_NORMALIZATION_MAP[rawUnit] || rawUnit;

  return {
    value: baseNum,
    unit: normUnit,
    hasExponent: !!match[2] || /[eE]/.test(match[1]),
  };
}

/**
 * Compares two numbers with a tolerance percentage (default ±1.5% for experimental/rounding tolerance)
 */
export function isNumericEquivalent(
  studentAnswer: string,
  targetAnswer: string,
  tolerancePercent = 1.5
): { isMatch: boolean; details: string } {
  const student = parseNumericWithUnit(studentAnswer);
  const target = parseNumericWithUnit(targetAnswer);

  if (!student || !target) {
    return { isMatch: false, details: 'Non-numeric format' };
  }

  // Unit compatibility check
  if (target.unit && student.unit && target.unit !== student.unit) {
    // Check possible metric prefix unit conversion (e.g. 0.025 dm3 vs 25 cm3, 1000 J vs 1 kJ)
    if (target.unit === 'dm3' && student.unit === 'cm3' && Math.abs(student.value / 1000 - target.value) <= Math.abs(target.value * 0.02)) {
      return { isMatch: true, details: 'Correct value with converted volume units' };
    }
    if (target.unit === 'kj' && student.unit === 'j' && Math.abs(student.value / 1000 - target.value) <= Math.abs(target.value * 0.02)) {
      return { isMatch: true, details: 'Correct value with converted energy units' };
    }
    return { isMatch: false, details: `Unit mismatch: expected ${target.unit}, got ${student.unit}` };
  }

  // Range / Tolerance check
  const diff = Math.abs(student.value - target.value);
  const maxAllowedDiff = Math.max(Math.abs(target.value) * (tolerancePercent / 100), 0.0001);

  if (diff <= maxAllowedDiff) {
    return { isMatch: true, details: 'Numeric match within tolerance' };
  }

  return { isMatch: false, details: `Value ${student.value} is outside tolerance range of ${target.value}` };
}

// ─── 3. Keyword Fuzzy & Typo Matching ─────────────────────────────────────────

export function getLevenshteinDistance(a: string, b: string): number {
  const matrix: number[][] = [];
  for (let i = 0; i <= b.length; i++) matrix[i] = [i];
  for (let j = 0; j <= a.length; j++) matrix[0][j] = j;

  for (let i = 1; i <= b.length; i++) {
    for (let j = 1; j <= a.length; j++) {
      if (b.charAt(i - 1) === a.charAt(j - 1)) {
        matrix[i][j] = matrix[i - 1][j - 1];
      } else {
        matrix[i][j] = Math.min(
          matrix[i - 1][j - 1] + 1, // substitution
          matrix[i][j - 1] + 1,     // insertion
          matrix[i - 1][j] + 1      // deletion
        );
      }
    }
  }
  return matrix[b.length][a.length];
}

export function isKeywordMatch(studentAnswer: string, acceptableKeywords: string[]): boolean {
  if (!studentAnswer || !acceptableKeywords || acceptableKeywords.length === 0) return false;
  if (parseNumericWithUnit(studentAnswer) !== null) return false;

  const isAr = isArabicText(studentAnswer) || acceptableKeywords.some(isArabicText);
  const prep = (s: string) => {
    let res = isAr ? normalizeArabicText(s) : s;
    return res
      .toLowerCase()
      .replace(/[.,\/#!$%\^&\*;:{}=\-_`~()]/g, '')
      .trim();
  };

  const cleanStudent = prep(studentAnswer);

  for (const keyword of acceptableKeywords) {
    if (parseNumericWithUnit(keyword) !== null) continue;
    const cleanKey = prep(keyword);

    // Exact match
    if (cleanStudent === cleanKey) return true;

    // Contains key phrase
    if (cleanStudent.includes(cleanKey) || cleanKey.includes(cleanStudent)) {
      if (cleanStudent.length >= 2 && cleanKey.length >= 2) return true;
    }

    // Levenshtein typo tolerance for words >= 5 characters
    if (cleanKey.length >= 5 && cleanStudent.length >= 5) {
      const dist = getLevenshteinDistance(cleanStudent, cleanKey);
      if (dist <= 1) return true;
    }
  }

  return false;
}

// ─── 4. Multi-Point Mark Scheme Clause Extractor & Evaluator ──────────────────

interface MarkSchemeTargetPoint {
  originalClause: string;
  label?: string;
  synonyms: string[];
  indexNum?: number;
  normLabel?: string;
  words?: Set<string>;
}

export const AFFIRMATIVE_SYNONYMS = new Set([
  'benar', 'true', 'b', 't', 'ya', 'yes', 'sesuai', 'setuju', 'agree', 'fakta', 'tepat', 'betul',
  'صحيح', 'صواب', 'نعم', 'صح', 'حق'
]);

export const NEGATIVE_SYNONYMS = new Set([
  'salah', 'false', 's', 'f', 'tidak', 'no',
  'tidak sesuai', 'tidaksesuai',
  'tidak setuju', 'tidaksetuju',
  'disagree', 'opini',
  'tidak tepat', 'tidaktepat',
  'خطأ', 'خطا', 'لا', 'غير صحيح', 'باطل'
]);

/**
 * Extracts a leading index number from a string, e.g. "1.", "(2)", "[3]", "IV.", "b."
 */
export function extractLeadingIndex(str?: string): number | undefined {
  if (!str) return undefined;
  const clean = str.trim();
  const numMatch = clean.match(/^\[?\s*(\d+)[\].:\)\s-]/);
  if (numMatch) return parseInt(numMatch[1], 10);

  const romanMatch = clean.match(/^\[?\s*(i|ii|iii|iv|v|vi|vii|viii|ix|x)[\].:\)\s-]/i);
  if (romanMatch) {
    const r = romanMatch[1].toLowerCase();
    const map: Record<string, number> = { i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9, x: 10 };
    return map[r];
  }

  const letterMatch = clean.match(/^\[?\s*([a-e])[\].:\)\s-]/i);
  if (letterMatch) {
    return letterMatch[1].toLowerCase().charCodeAt(0) - 96;
  }

  return undefined;
}

/**
 * Extracts core words from a statement label, ignoring LaTeX formulas and symbols
 */
export function extractLabelWords(str?: string): Set<string> {
  if (!str) return new Set();
  const cleaned = str
    .toLowerCase()
    .replace(/\$[^$]*\$/g, ' ') // strip inline latex formulas e.g. $OH^-$
    .replace(/\\(?:text|mathrm|ce)\{[^}]*\}/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ');
  const words = cleaned.split(/\s+/).filter((w) => w.length >= 2);
  return new Set(words);
}

/**
 * Splits a key-value pair string (e.g. "Row: Value" or "Row = Value" or "Row -> Value") safely.
 * Avoids splitting on hyphens inside LaTeX formulas ($OH^-$) or hyphenated words.
 */
export function splitPair(pair: string): { rawLabel: string; rawVal: string } | null {
  const trimmed = pair.trim();
  if (!trimmed) return null;

  const colonIdx = trimmed.lastIndexOf(':');
  const equalsIdx = trimmed.lastIndexOf('=');
  const arrowIdx = Math.max(trimmed.lastIndexOf('->'), trimmed.lastIndexOf('→'));
  const spacedDashIdx = trimmed.lastIndexOf(' - ');

  let splitIdx = -1;
  let sepLen = 1;

  if (colonIdx !== -1) {
    splitIdx = colonIdx;
    sepLen = 1;
  } else if (equalsIdx !== -1) {
    splitIdx = equalsIdx;
    sepLen = 1;
  } else if (arrowIdx !== -1) {
    splitIdx = arrowIdx;
    sepLen = trimmed.startsWith('->', arrowIdx) ? 2 : 1;
  } else if (spacedDashIdx !== -1) {
    splitIdx = spacedDashIdx;
    sepLen = 3;
  }

  if (splitIdx !== -1) {
    const rawLabel = trimmed.substring(0, splitIdx).trim().replace(/\.+$/, '');
    const rawVal = trimmed.substring(splitIdx + sepLen).trim().replace(/\.+$/, '');
    if (rawLabel && rawVal) {
      return { rawLabel, rawVal };
    }
  }
  return null;
}

/**
 * Checks if two values are equivalent, supporting binary True/False/Benar/Salah equivalents,
 * chemical formulas, numbers, and keyword matches.
 */
export function areValuesEquivalent(studentVal: string, expectedVal: string): boolean {
  if (!studentVal || !expectedVal) return false;
  const isAr = isArabicText(studentVal) || isArabicText(expectedVal);
  const normS = isAr ? normalizeArabicText(studentVal) : studentVal;
  const normE = isAr ? normalizeArabicText(expectedVal) : expectedVal;

  const s = normS.trim().toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const e = normE.trim().toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  if (!s || !e) return false;
  if (s === e) return true;
  const sIsAff = AFFIRMATIVE_SYNONYMS.has(s);
  const sIsNeg = NEGATIVE_SYNONYMS.has(s);
  const eIsAff = AFFIRMATIVE_SYNONYMS.has(e);
  const eIsNeg = NEGATIVE_SYNONYMS.has(e);
  if (sIsAff && eIsAff) return true;
  if (sIsNeg && eIsNeg) return true;
  if ((sIsAff && eIsNeg) || (sIsNeg && eIsAff)) return false;
  if (s.includes(e) || e.includes(s)) return true;
  if (isChemicalEquivalent(studentVal, expectedVal)) return true;
  const numRes = isNumericEquivalent(studentVal, expectedVal);
  if (numRes.isMatch) return true;
  return false;
}

/**
 * Extracts table data row labels from a question text markdown table if available
 */
export function extractQuestionTableLabels(questionText?: string): string[] {
  if (!questionText || !questionText.includes('|')) return [];
  const lines = questionText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const tableRows: string[] = [];
  for (const line of lines) {
    if (line.startsWith('|') || (line.match(/\|/g) || []).length >= 2) {
      const clean = line.replace(/^\|/, '').replace(/\|$/, '');
      const cells = clean.split('|').map((c) => c.trim());
      const isSep = cells.length > 0 && cells.every((c) => /^:?-+:?$/.test(c) || /^[-:\s]+$/.test(c));
      if (!isSep) {
        tableRows.push(clean);
      }
    }
  }
  if (tableRows.length >= 2) {
    const dataRows = tableRows.slice(1).map((r) => {
      const cells = r.split('|').map((c) => c.trim());
      if (cells.length >= 4 && /^\d+$/.test(cells[0])) {
        return `${cells[0]}. ${cells[1]}`;
      }
      return cells[0] || '';
    }).filter(Boolean);
    return dataRows;
  }
  return [];
}

/**
 * Strips mark allocations (e.g. [1], [M1], (1 mark)) and extracts the target value after any label
 */
export function cleanMarkSchemeClause(clause: string): { label?: string; target: string } {
  const str = clause
    .replace(/\[[A-Za-z0-9\s]+\]/g, '')
    .replace(/\([0-9]+\s*(?:marks?)?\)/gi, '')
    .trim();

  const pair = splitPair(str);
  if (pair && pair.rawLabel && pair.rawVal) {
    return { label: pair.rawLabel, target: pair.rawVal };
  }

  return { target: str };
}

/**
 * Parses a raw mark scheme string into a list of required target points with synonyms
 */
export function parseMarkSchemeTargetPoints(msText: string): MarkSchemeTargetPoint[] {
  if (!msText) return [];

  // Split on semicolons, newlines, or bullets
  const rawClauses = msText
    .split(/;|\n|•/)
    .map((c) => c.trim())
    .filter(Boolean);

  const points: MarkSchemeTargetPoint[] = [];

  for (let cIdx = 0; cIdx < rawClauses.length; cIdx++) {
    const clause = rawClauses[cIdx];
    const { label, target } = cleanMarkSchemeClause(clause);
    if (!target) continue;

    // Split target into synonyms / alternatives (e.g. "liquid / molten" or "CO2 OR carbon dioxide")
    const rawSyns = target.split(/\s+OR\s+|\/|\|/i).map((s) => s.trim()).filter(Boolean);
    const synonyms: string[] = [];

    for (const syn of rawSyns) {
      synonyms.push(syn);

      // Auto-expand affirmative or negative binary equivalents
      const cleanLower = syn.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
      if (AFFIRMATIVE_SYNONYMS.has(cleanLower)) {
        ['Benar', 'True', 'B', 'T', 'Ya', 'Sesuai', 'Setuju', 'Tepat'].forEach((v) => {
          if (!synonyms.includes(v)) synonyms.push(v);
        });
      } else if (NEGATIVE_SYNONYMS.has(cleanLower)) {
        ['Salah', 'False', 'S', 'F', 'Tidak', 'Tidak Sesuai', 'Tidak Setuju', 'Tidak Tepat'].forEach((v) => {
          if (!synonyms.includes(v)) synonyms.push(v);
        });
      }

      // Also expand chemical formulas if applicable
      const exp = expandFormulaSearch(syn);
      for (const t of exp.expandedTokens) {
        if (t && !synonyms.includes(t)) synonyms.push(t);
      }
    }

    if (synonyms.length > 0) {
      const idx = extractLeadingIndex(label) ?? (cIdx + 1);
      const normLabel = label ? label.toLowerCase().replace(/[^a-z0-9]/g, '') : undefined;
      const words = label ? extractLabelWords(label) : undefined;

      points.push({
        originalClause: clause,
        label,
        synonyms,
        indexNum: idx,
        normLabel,
        words,
      });
    }
  }

  return points;
}

/**
 * Checks if a student's response satisfies a multi-point mark scheme (e.g. "liquid and solid" or "Place: Conservation; Padar Island: Natural Beauty")
 */
export function evaluateMultiPointAnswer(
  studentAnswer: string,
  targetPoints: MarkSchemeTargetPoint[],
  question?: Question,
  subIndex?: number
): { matchedCount: number; totalPoints: number; isAllMatched: boolean; matchedPoints: string[]; feedbackSummary: string } {
  if (!studentAnswer || targetPoints.length === 0) {
    return { matchedCount: 0, totalPoints: targetPoints.length, isAllMatched: false, matchedPoints: [], feedbackSummary: '' };
  }

  // 1. If target points have labels (e.g. table/matching questions: "1. Statement: Benar; 2. Statement: Salah"),
  // parse the student's answer as key-value pairs
  const hasLabels = targetPoints.some((p) => p.label && p.label.trim().length > 0);

  if (hasLabels) {
    // Parse student's key-value pairs
    interface ParsedStudentPair {
      rawLabel: string;
      normLabel: string;
      val: string;
      indexNum?: number;
      words: Set<string>;
    }

    const studentPairs: ParsedStudentPair[] = [];
    const rawPairs = studentAnswer.split(/[;\n]/).map((s) => s.trim()).filter(Boolean);

    for (let pIdx = 0; pIdx < rawPairs.length; pIdx++) {
      const p = rawPairs[pIdx];
      const parsed = splitPair(p);
      if (parsed) {
        const indexNum = extractLeadingIndex(parsed.rawLabel) ?? (pIdx + 1);
        const normLabel = parsed.rawLabel.toLowerCase().replace(/[^a-z0-9]/g, '');
        const words = extractLabelWords(parsed.rawLabel);
        studentPairs.push({
          rawLabel: parsed.rawLabel,
          normLabel,
          val: parsed.rawVal,
          indexNum,
          words,
        });
      } else {
        // Line without separator (e.g. "Benar" in a sequence of answers)
        studentPairs.push({
          rawLabel: p,
          normLabel: p.toLowerCase().replace(/[^a-z0-9]/g, ''),
          val: p,
          indexNum: pIdx + 1,
          words: extractLabelWords(p),
        });
      }
    }

    // Extract table rows from question if present for ground-truth row alignment
    const qText = (subIndex !== undefined && question?.sub_questions?.[subIndex]?.question_text)
      ? question.sub_questions[subIndex].question_text
      : (typeof question?.question_text === 'string' ? question.question_text : '');
    const tableLabels = extractQuestionTableLabels(qText);

    let matchedCount = 0;
    const matchedPoints: string[] = [];
    const usedStudentPairIndices = new Set<number>();

    for (let ptIdx = 0; ptIdx < targetPoints.length; ptIdx++) {
      const point = targetPoints[ptIdx];
      let matchedPairIdx = -1;

      // Strategy A: Match by explicit leading index number (e.g. Row 3 to Point 3)
      if (point.indexNum !== undefined) {
        matchedPairIdx = studentPairs.findIndex(
          (sp, idx) => !usedStudentPairIndices.has(idx) && sp.indexNum === point.indexNum
        );
      }

      // Strategy B: Exact normalized label match
      if (matchedPairIdx === -1 && point.normLabel) {
        matchedPairIdx = studentPairs.findIndex(
          (sp, idx) => !usedStudentPairIndices.has(idx) && sp.normLabel === point.normLabel
        );
      }

      // Strategy C: Table row alignment if question markdown table exists
      if (matchedPairIdx === -1 && tableLabels.length > 0 && ptIdx < tableLabels.length) {
        const expectedTableLabel = tableLabels[ptIdx].toLowerCase().replace(/[^a-z0-9]/g, '');
        matchedPairIdx = studentPairs.findIndex(
          (sp, idx) => !usedStudentPairIndices.has(idx) && (
            sp.normLabel === expectedTableLabel ||
            (expectedTableLabel.length >= 4 && sp.normLabel.includes(expectedTableLabel))
          )
        );
      }

      // Strategy D: Substring inclusion match (if length >= 4)
      if (matchedPairIdx === -1 && point.normLabel && point.normLabel.length >= 4) {
        matchedPairIdx = studentPairs.findIndex(
          (sp, idx) => !usedStudentPairIndices.has(idx) && (
            sp.normLabel.includes(point.normLabel!) ||
            point.normLabel!.includes(sp.normLabel)
          )
        );
      }

      // Strategy E: Keyword word overlap (Jaccard / intersection)
      if (matchedPairIdx === -1 && point.words && point.words.size > 0) {
        let bestScore = 0;
        let bestCandidateIdx = -1;
        for (let spIdx = 0; spIdx < studentPairs.length; spIdx++) {
          if (usedStudentPairIndices.has(spIdx)) continue;
          const sp = studentPairs[spIdx];
          let intersection = 0;
          for (const w of point.words) {
            if (sp.words.has(w)) intersection++;
          }
          if (intersection > bestScore && intersection >= 2) {
            bestScore = intersection;
            bestCandidateIdx = spIdx;
          }
        }
        if (bestCandidateIdx !== -1) {
          matchedPairIdx = bestCandidateIdx;
        }
      }

      // Strategy F: Positional alignment fallback if target and student counts match
      if (matchedPairIdx === -1 && ptIdx < studentPairs.length && !usedStudentPairIndices.has(ptIdx)) {
        if (studentPairs.length === targetPoints.length) {
          matchedPairIdx = ptIdx;
        }
      }

      let pointMatched = false;
      if (matchedPairIdx !== -1) {
        const studentPair = studentPairs[matchedPairIdx];
        usedStudentPairIndices.add(matchedPairIdx);

        for (const syn of point.synonyms) {
          if (areValuesEquivalent(studentPair.val, syn)) {
            pointMatched = true;
            break;
          }
        }
      } else {
        // Fallback: Proximity search in unparsed student answer text
        const cleanStudent = studentAnswer.toLowerCase();
        for (const syn of point.synonyms) {
          const cleanSyn = syn.toLowerCase().trim();
          if (point.label && cleanStudent.includes(point.label.toLowerCase()) && cleanStudent.includes(cleanSyn)) {
            pointMatched = true;
            break;
          }
        }
      }

      if (pointMatched) {
        matchedCount++;
        matchedPoints.push(point.label ? `${point.label}: ${point.synonyms[0]}` : point.synonyms[0]);
      }
    }

    const isAllMatched = matchedCount === targetPoints.length;
    const feedbackSummary = targetPoints
      .map((p) => (p.label ? `${p.label}: ${p.synonyms[0]}` : p.synonyms[0]))
      .join('; ');

    return {
      matchedCount,
      totalPoints: targetPoints.length,
      isAllMatched,
      matchedPoints,
      feedbackSummary,
    };
  }

  // 2. Free-form multi-clause points without labels
  const cleanStudent = studentAnswer
    .toLowerCase()
    .replace(/[.,\/#!$%\^&\*;:{}=\-_`~()]/g, ' ')
    .trim();
  const studentWords = cleanStudent.split(/\s+/).filter(Boolean);

  let matchedCount = 0;
  const matchedPoints: string[] = [];

  for (const point of targetPoints) {
    let pointMatched = false;

    for (const syn of point.synonyms) {
      // 1. Direct or substring match
      const cleanSyn = syn.toLowerCase().replace(/[.,\/#!$%\^&\*;:{}=\-_`~()]/g, ' ').trim();
      if (!cleanSyn) continue;

      if (cleanStudent.includes(cleanSyn)) {
        pointMatched = true;
        break;
      }

      // 2. Chemical equivalence match
      for (const sWord of studentWords) {
        if (isChemicalEquivalent(sWord, syn)) {
          pointMatched = true;
          break;
        }
      }
      if (pointMatched) break;

      // 3. Word-set match (e.g. all words of "carbon dioxide" in student's answer)
      const synWords = cleanSyn.split(/\s+/).filter(Boolean);
      if (synWords.length > 0 && synWords.every((w) => studentWords.includes(w))) {
        pointMatched = true;
        break;
      }

      // 4. Typo / Levenshtein fuzzy match
      if (syn.length >= 5) {
        for (const sWord of studentWords) {
          if (sWord.length >= 4 && getLevenshteinDistance(sWord, cleanSyn) <= 1) {
            pointMatched = true;
            break;
          }
        }
        if (pointMatched) break;
      }
    }

    if (pointMatched) {
      matchedCount++;
      matchedPoints.push(point.label ? `${point.label}: ${point.synonyms[0]}` : point.synonyms[0]);
    }
  }

  const isAllMatched = matchedCount === targetPoints.length;
  const feedbackSummary = targetPoints
    .map((p) => (p.label ? `${p.label}: ${p.synonyms[0]}` : p.synonyms[0]))
    .join('; ');

  return {
    matchedCount,
    totalPoints: targetPoints.length,
    isAllMatched,
    matchedPoints,
    feedbackSummary,
  };
}

// ─── 5. Main Deterministic Evaluation Dispatcher ──────────────────────────────

/**
 * Extracts list of acceptable answers from question mark schemes, guidance, or sub-questions
 */
export function extractAcceptableAnswers(question: Question, subIndex?: number): string[] {
  const result: string[] = [];

  // Check sub-question mark scheme first
  if (subIndex !== undefined && question.sub_questions && question.sub_questions[subIndex]) {
    const sq = question.sub_questions[subIndex];
    if (sq.mark_scheme) {
      if (typeof sq.mark_scheme === 'string') result.push(sq.mark_scheme);
      else if (typeof (sq as any).mark_scheme === 'object') {
        const obj: any = sq.mark_scheme;
        if (Array.isArray(obj.acceptable_answers)) result.push(...obj.acceptable_answers);
        if (Array.isArray(obj.marking_points)) result.push(...obj.marking_points);
      }
    }
    if (sq.options && sq.options.length > 0) result.push(sq.options[0]);
  }

  // Check parent question mark_scheme
  if (question.mark_scheme) {
    if (typeof question.mark_scheme === 'string') {
      result.push(question.mark_scheme);
    } else {
      if (question.mark_scheme.acceptable_answers) {
        result.push(...question.mark_scheme.acceptable_answers);
      }
      if (question.mark_scheme.marking_points) {
        result.push(...question.mark_scheme.marking_points);
      }
    }
  }

  // Check simple options (for MCQ / Single choice)
  if (question.options && question.options.length > 0) {
    const cIdx = resolveMcqCorrectOptionIndex(question, subIndex);
    if (cIdx >= 0 && cIdx < question.options.length) {
      if (typeof question.options[cIdx] === 'string') {
        result.push(question.options[cIdx]);
      }
      result.push(String.fromCharCode(65 + cIdx));
    }
  }

  return Array.from(
    new Set(
      result
        .filter((s): s is string => typeof s === 'string')
        .map((s) => s.trim())
        .filter(Boolean)
    )
  );
}

/**
 * Resolves the correct 0-based option index (0 = A, 1 = B, 2 = C, 3 = D) for an MCQ question.
 * Robustly parses Cambridge mark scheme formats such as "C [1]", "B", "[A]", "Option D",
 * as well as comparing mark scheme text against option text.
 */
export function resolveMcqCorrectOptionIndex(question: Question, subIndex?: number): number {
  const options = (subIndex !== undefined && question.sub_questions?.[subIndex]?.options)
    ? question.sub_questions[subIndex].options
    : question.options;

  if (!options || options.length === 0) return -1;

  // 1. Direct property check across all common field conventions
  const directCandidates = [
    (question as any).correct_option,
    (question as any).correctOption,
    (question as any).correct_answer,
    (question as any).correctAnswer,
    (question as any).answer,
    (question as any).solution,
  ];
  for (const directProp of directCandidates) {
    if (directProp !== undefined && directProp !== null) {
      if (typeof directProp === 'number' && directProp >= 0 && directProp < options.length) {
        return directProp;
      }
      const num = Number(directProp);
      if (!isNaN(num) && num >= 0 && num < options.length) {
        return num;
      }
      const str = String(directProp).trim();
      const upperStr = str.toUpperCase();
      if (upperStr.length === 1 && upperStr >= 'A' && upperStr <= 'Z') {
        const idx = upperStr.charCodeAt(0) - 65;
        if (idx < options.length) return idx;
      }
      if (ARABIC_OPTION_TO_INDEX[str] !== undefined) {
        const idx = ARABIC_OPTION_TO_INDEX[str];
        if (idx < options.length) return idx;
      }
    }
  }

  // 2. Extract mark scheme candidates
  const candidates: string[] = [];
  if (subIndex !== undefined && question.sub_questions?.[subIndex]) {
    const sq = question.sub_questions[subIndex];
    if (sq.mark_scheme) {
      if (typeof sq.mark_scheme === 'string') {
        candidates.push(sq.mark_scheme);
      } else if (typeof (sq as any).mark_scheme === 'object') {
        const obj: any = sq.mark_scheme;
        if (Array.isArray(obj.acceptable_answers)) candidates.push(...obj.acceptable_answers);
        if (Array.isArray(obj.marking_points)) candidates.push(...obj.marking_points);
      }
    }
  }
  if (question.mark_scheme) {
    if (typeof question.mark_scheme === 'string') {
      candidates.push(question.mark_scheme);
    } else {
      // Prioritize acceptable_answers first (e.g. ["C"], ["B"])
      if (question.mark_scheme.acceptable_answers) {
        candidates.push(...question.mark_scheme.acceptable_answers);
      }
      if (question.mark_scheme.marking_points) {
        candidates.push(...question.mark_scheme.marking_points);
      }
    }
  }

  // 3. Match letter (A-Z or Arabic أ, ب, ج, د, هـ) from mark scheme strings
  for (const cand of candidates) {
    if (!cand) continue;
    const clean = String(cand).trim();

    // Match patterns like "C", "C [1]", "[C]", "(C)", "Option C", "Option C: ...", "Answer: C", "Ans: C", "C. ...", "C - ...", "E", "Option E"
    const match = clean.match(/(?:^|[\s\[\(]|Option\s*|Answer\s*[:\s]*|Ans\s*[:\s]*)([A-Z])(?:[\s\]\)\.:,-]*\[\d+\]|[\s\]\)\.:,-]|$)/i);
    if (match && match[1]) {
      const letter = match[1].toUpperCase();
      const idx = letter.charCodeAt(0) - 65;
      if (idx >= 0 && idx < options.length) {
        return idx;
      }
    }

    // Match Arabic option letter patterns like "أ", "الخيار أ", "الجواب: ب", "(ج)", "د [1]"
    const arMatch = clean.match(/(?:^|[\s\[\(]|الخيار\s*|الإجابة\s*[:\s]*|الجواب\s*[:\s]*)([أإآابجددهـ])(?:[\s\]\)\.:,-]*\[\d+\]|[\s\]\)\.:,-]|$)/u);
    if (arMatch && arMatch[1]) {
      const arIdx = ARABIC_OPTION_TO_INDEX[arMatch[1]];
      if (arIdx !== undefined && arIdx < options.length) {
        return arIdx;
      }
    }
  }

  // 4. Match full option text against mark scheme text
  for (let oIdx = 0; oIdx < options.length; oIdx++) {
    const optText = options[oIdx].replace(/^[A-Za-z][\.\)\s:]+/, '').trim().toLowerCase();
    if (optText.length >= 3) {
      for (const cand of candidates) {
        const cleanCand = String(cand).toLowerCase();
        if (cleanCand.includes(optText) || optText.includes(cleanCand)) {
          return oIdx;
        }
      }
    }
  }

  // 5. Check if any option itself indicates correctness (e.g. contains "[x]" or "*")
  for (let oIdx = 0; oIdx < options.length; oIdx++) {
    const opt = options[oIdx].trim();
    if (opt.startsWith('*') || opt.startsWith('[x]') || opt.startsWith('[X]') || /\(correct\)/i.test(opt)) {
      return oIdx;
    }
  }

  return -1;
}

/**
 * Extracts multiple target choice letters (e.g. ["B", "D"] from "B;D", "B, D", "B; D", "B dan D", "B, C, E", etc.)
 */
export function extractMultiSelectTargetLetters(candidates: string[]): string[] {
  for (const cand of candidates) {
    if (!cand) continue;
    const clean = String(cand).trim();

    // Remove surrounding brackets or quotes
    const stripped = clean.replace(/^[\[\(]/, '').replace(/[\]\)]$/, '').trim();

    // Check if the string has multiple single letters separated by commas, semicolons, slashes, 'and', 'dan', '&', or whitespace
    // e.g. "B;D", "B; D", "B, D", "B,D", "B / D", "B dan D", "B and D", "B & D", "A, B, C", "A; C; D"
    // Also matches "Pilihan: B, D", "Kunci: B; D", "Answers: B dan D", "Option B, Option D"
    const hasMultipleLetters =
      /^[A-Za-z](?:\s*[,;\/&|\s]|\s+(?:and|dan)\s+)\s*[A-Za-z]/i.test(stripped) ||
      /(?:Correct|Answers?|Pilihan|Kunci|Jawaban|Options?)[:\s]*[A-Za-z](?:\s*[,;\/&|\s]|\s+(?:and|dan)\s+)\s*[A-Za-z]/i.test(stripped) ||
      /Option\s+[A-Za-z].*Option\s+[A-Za-z]/i.test(stripped);

    if (hasMultipleLetters) {
      // Remove marks like [1], [2] and words
      const sanitized = stripped
        .replace(/\[\d+\]/g, ' ')
        .replace(/\b(?:and|dan|options?|pilihan|jawaban|kunci|correct|answers?)\b/gi, ' ');

      const letters = sanitized.toUpperCase().match(/\b[A-Z]\b/g);
      if (letters && letters.length >= 2) {
        return Array.from(new Set(letters)).sort();
      }
    }
  }
  return [];
}

/**
 * Resolves the display model answer text for a question (supporting MCQ, Multiple Select, and Structured).
 */
export function resolveQuestionModelAnswer(question: Question, subIndex?: number): string {
  const options = (subIndex !== undefined && question.sub_questions?.[subIndex]?.options)
    ? question.sub_questions[subIndex].options
    : question.options;

  const candidates: string[] = [];
  if (subIndex !== undefined && question.sub_questions?.[subIndex]) {
    const sq = question.sub_questions[subIndex];
    if (sq.mark_scheme) {
      if (typeof sq.mark_scheme === 'string') candidates.push(sq.mark_scheme);
      else if (typeof (sq as any).mark_scheme === 'object') {
        const obj: any = sq.mark_scheme;
        if (Array.isArray(obj.acceptable_answers)) candidates.push(...obj.acceptable_answers);
        if (Array.isArray(obj.marking_points)) candidates.push(...obj.marking_points);
      }
    }
  }
  if (question.mark_scheme) {
    if (typeof question.mark_scheme === 'string') candidates.push(question.mark_scheme);
    else {
      if (question.mark_scheme.acceptable_answers) candidates.push(...question.mark_scheme.acceptable_answers);
      if (question.mark_scheme.marking_points) candidates.push(...question.mark_scheme.marking_points);
    }
  }

  if (options && options.length > 0) {
    const hasVisualOpts = hasAnyOptionDiagrams(question, options);
    const multiLetters = extractMultiSelectTargetLetters(candidates);
    if (multiLetters.length >= 2) {
      return multiLetters
        .map((l) => {
          const idx = l.charCodeAt(0) - 65;
          const rawOptText = options[idx] ? stripInlineMarkdownImage(options[idx]).replace(/^[A-Za-z][\.\)\s:]+/, '').trim() : '';
          return rawOptText ? `Option ${l} (${rawOptText})` : (hasVisualOpts ? `Option ${l} (Diagram)` : `Option ${l}`);
        })
        .join('; ');
    }

    const cIdx = resolveMcqCorrectOptionIndex(question, subIndex);
    if (cIdx >= 0) {
      const letter = String.fromCharCode(65 + cIdx);
      const rawOptText = options[cIdx] ? stripInlineMarkdownImage(options[cIdx]).replace(/^[A-Za-z][\.\)\s:]+/, '').trim() : '';
      return rawOptText ? `Option ${letter}: ${rawOptText}` : (hasVisualOpts ? `Option ${letter} (Diagram)` : `Option ${letter}`);
    }
  }

  if (subIndex !== undefined && question.sub_questions?.[subIndex]) {
    const sqMs: any = question.sub_questions[subIndex].mark_scheme;
    if (typeof sqMs === 'string' && sqMs.trim()) return sqMs.trim();
    if (Array.isArray(sqMs?.acceptable_answers) && sqMs.acceptable_answers.length > 0) {
      return sqMs.acceptable_answers.join('; ');
    }
    if (Array.isArray(sqMs?.marking_points) && sqMs.marking_points.length > 0) {
      return sqMs.marking_points.join('; ');
    }
    return 'See mark scheme';
  }

  const qMs: any = question.mark_scheme;
  if (typeof qMs === 'string' && qMs.trim()) {
    return qMs.trim();
  }
  if (Array.isArray(qMs?.acceptable_answers) && qMs.acceptable_answers.length > 0) {
    return qMs.acceptable_answers.join('; ');
  }
  if (Array.isArray(qMs?.marking_points) && qMs.marking_points.length > 0) {
    return qMs.marking_points.join('; ');
  }

  if (Array.isArray(question.sub_questions) && question.sub_questions.length > 0) {
    const partLines: string[] = [];
    question.sub_questions.forEach((sq, idx) => {
      const resolved = resolveQuestionModelAnswer(question, idx);
      if (resolved && resolved !== 'See mark scheme') {
        const cleanSubId = String(sq.sub_id || (sq as any).id || String.fromCharCode(97 + idx)).replace(/^\(+|\)+$/g, '').trim();
        partLines.push(`(${cleanSubId}) ${resolved}`);
      }
    });
    if (partLines.length > 0) {
      return partLines.join('\n');
    }
  }

  return 'See mark scheme';
}

/**
 * Extracts a map of gap number to accepted answer strings from mark scheme and question text
 */
export function extractGapExpectedMap(question: Question, subIndex?: number): Record<string, string[]> {
  const numberedMap: Record<string, string[]> = {};
  const unnumberedAnswers: string[] = [];
  const acceptable = extractAcceptableAnswers(question, subIndex);

  const qText =
    subIndex !== undefined && question.sub_questions?.[subIndex]
      ? question.sub_questions[subIndex].question_text
      : typeof question.question_text === 'string'
        ? question.question_text
        : '';

  const splitGapAlternatives = (rawVal: string) =>
    rawVal
      .split(/\s*[/;|,]\s*|\s+OR\s+/i)
      .map((s) => cleanMarkSchemeClause(s).target || s)
      .map((s) => s.trim())
      .filter(Boolean);

  // 1. Parse from mark scheme lines (e.g. "[1] Paris / City of Light", "Gap 1: released", "1: 1998", "(1) water")
  acceptable.forEach((line) => {
    if (!line) return;
    const str = String(line).trim();

    const gapMatch = str.match(
      /^(?:(?:gap|blank)\s*#?\s*(\d+)\s*[:.)-]\s*|(?:gap|blank)\s*#?\s*(\d+)\s+|(?:\[(\d+)\]|\((\d+)\))\s*[:.-]?\s*|(\d+)\s*[:.)]\s+|(\d+)\s+-\s+)(.+)$/i
    );
    const explicitNum =
      gapMatch?.[1] ||
      gapMatch?.[2] ||
      gapMatch?.[3] ||
      gapMatch?.[4] ||
      gapMatch?.[5] ||
      gapMatch?.[6];
    const explicitPayload = gapMatch?.[7];

    if (explicitNum && explicitPayload) {
      const answers = splitGapAlternatives(explicitPayload);
      if (!numberedMap[explicitNum]) numberedMap[explicitNum] = [];
      answers.forEach((a) => {
        if (!numberedMap[explicitNum].includes(a)) numberedMap[explicitNum].push(a);
      });
    } else {
      splitGapAlternatives(str).forEach((a) => {
        if (!unnumberedAnswers.includes(a)) unnumberedAnswers.push(a);
      });
    }
  });

  // 2. Also check question_text for inline embedded answer syntax e.g. [1: Springfield]
  if (qText) {
    const inlineMatches = qText.matchAll(/\[\s*(\d+)\s*:\s*([^\]]+)\]/g);
    for (const m of inlineMatches) {
      const gNum = m[1];
      const ans = m[2].trim();
      if (!numberedMap[gNum]) numberedMap[gNum] = [];
      if (!numberedMap[gNum].includes(ans)) numberedMap[gNum].push(ans);
    }
  }

  // If explicit Gap/numbered labels exist, preserve exact per-gap isolation without
  // collapsing unnumbered `acceptable_answers` into gap 1.
  if (Object.keys(numberedMap).length > 0) {
    return numberedMap;
  }

  const map: Record<string, string[]> = {};
  const parsedGaps = parseGapSegments(qText || '').filter((s) => s.type === 'gap');
  if (parsedGaps.length > 1 && unnumberedAnswers.length === parsedGaps.length) {
    parsedGaps.forEach((g, idx) => {
      const key = String(g.gapNum);
      map[key] = [unnumberedAnswers[idx]];
    });
    return map;
  }

  if (unnumberedAnswers.length > 0) {
    map['1'] = unnumberedAnswers;
  }

  return map;
}

/**
 * Parses student answers into a map of gap number to answer string
 */
export function parseStudentGapAnswers(rawAnswer: string | number | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (rawAnswer === undefined || rawAnswer === null) return result;

  const str = String(rawAnswer).trim();
  if (!str) return result;

  // 1. JSON object string e.g. {"1": "Paris", "2": "1998"} or {"gap_1": "Paris"}
  if (str.startsWith('{') && str.endsWith('}')) {
    try {
      const parsed = JSON.parse(str);
      if (typeof parsed === 'object' && parsed !== null) {
        Object.entries(parsed).forEach(([k, v]) => {
          const numKey = k.replace(/^gap_?/i, '').trim();
          result[numKey] = String(v || '').trim();
        });
        if (Object.keys(result).length > 0) return result;
      }
    } catch {
      // Robust regex fallback for unescaped LaTeX backslashes or quotation marks
      const kvRegex = /"([^"]+)"\s*:\s*(?:"([^"]*)"|([^\s,}]+))/g;
      let kvMatch: RegExpExecArray | null;
      let foundKv = false;
      while ((kvMatch = kvRegex.exec(str)) !== null) {
        foundKv = true;
        const k = kvMatch[1].replace(/^gap_?/i, '').trim();
        const v = (kvMatch[2] !== undefined ? kvMatch[2] : kvMatch[3] || '').trim();
        result[k] = v;
      }
      if (foundKv && Object.keys(result).length > 0) return result;
    }
  }

  // 2. Structured string e.g. "[1] Paris; [2] 1998" or "1. Paris; 2. 1998"
  const gapPattern = /(?:\[|\b)(\d+)(?:\]|[:\.\)\s-])\s*([^;\[\n]+)/g;
  let match: RegExpExecArray | null;
  let foundStructured = false;

  while ((match = gapPattern.exec(str)) !== null) {
    foundStructured = true;
    const gNum = match[1];
    const val = match[2].trim();
    result[gNum] = val;
  }

  if (foundStructured) return result;

  // 3. Fallback: single answer string maps to gap 1
  result['1'] = str;
  return result;
}

export function resolveDataTableTargetsForEval(question: Question, subIndex?: number) {
  if (subIndex !== undefined) {
    const sq = question.sub_questions?.[subIndex];
    if (sq && hasBlankDataTableCells(sq.data_tables)) {
      return extractDataTableBlankTargets(sq.data_tables);
    }
    if (subIndex === findTableCompletionSubIndex(question)) {
      return extractDataTableBlankTargets(question.data_tables);
    }
    return [];
  }
  return extractDataTableBlankTargets(question.data_tables);
}

/**
 * Evaluates a student response deterministically. Returns isHandled: true if evaluation succeeded without AI.
 */
export function gradeDeterministicAnswer(
  studentAnswer: string | number,
  question: Question,
  subIndex?: number
): DeterministicGradeResult {
  const maxMarks = (subIndex !== undefined && question.sub_questions?.[subIndex])
    ? question.sub_questions[subIndex].marks || 1
    : question.marks || 1;

  if (studentAnswer === undefined || studentAnswer === null || String(studentAnswer).trim() === '') {
    return {
      isHandled: true,
      earnedMarks: 0,
      maxMarks,
      isCorrect: false,
      matchType: 'unhandled',
      feedback: 'No answer provided.',
    };
  }

  const rawAnswerStr = String(studentAnswer).trim();

  // A0. Check Multiple Choice Question (MCQ) / Multi-Select Evaluation
  const options = (subIndex !== undefined && question.sub_questions?.[subIndex]?.options)
    ? question.sub_questions[subIndex].options
    : question.options;

  if (options && options.length > 0) {
    const candidates: string[] = [];
    if (subIndex !== undefined && question.sub_questions?.[subIndex]) {
      const sq = question.sub_questions[subIndex];
      if (sq.mark_scheme) {
        if (typeof sq.mark_scheme === 'string') candidates.push(sq.mark_scheme);
        else if (typeof (sq as any).mark_scheme === 'object') {
          const obj: any = sq.mark_scheme;
          if (Array.isArray(obj.acceptable_answers)) candidates.push(...obj.acceptable_answers);
          if (Array.isArray(obj.marking_points)) candidates.push(...obj.marking_points);
        }
      }
    }
    if (question.mark_scheme) {
      if (typeof question.mark_scheme === 'string') candidates.push(question.mark_scheme);
      else {
        if (question.mark_scheme.acceptable_answers) candidates.push(...question.mark_scheme.acceptable_answers);
        if (question.mark_scheme.marking_points) candidates.push(...question.mark_scheme.marking_points);
      }
    }

    // Check Multi-Select (e.g. "B, C" or "B, C, E")
    const multiTargetLetters = extractMultiSelectTargetLetters(candidates);
    if (multiTargetLetters.length >= 2) {
      const studentLetters = Array.from(new Set(rawAnswerStr.toUpperCase().match(/[A-Z]/g) || [])).sort();
      const isExactMatch = studentLetters.join('') === multiTargetLetters.join('');

      const correctSelected = studentLetters.filter((l) => multiTargetLetters.includes(l));
      const incorrectSelected = studentLetters.filter((l) => !multiTargetLetters.includes(l));
      const missedTargets = multiTargetLetters.filter((l) => !studentLetters.includes(l));

      // Exact match earns full marks; any partial/imperfect selection with at least one
      // correct choice earns 1 mark (when maxMarks > 1); 0 correct picks earns 0.
      const earnedMarks = isExactMatch
        ? maxMarks
        : correctSelected.length > 0 && maxMarks > 1
          ? 1
          : 0;

      let feedback = '';
      if (isExactMatch) {
        feedback = `✓ Correct multi-select: ${multiTargetLetters.join(', ')}`;
      } else {
        const breakdownParts: string[] = [];
        if (correctSelected.length > 0) breakdownParts.push(`✓ Correct: ${correctSelected.join(', ')}`);
        if (incorrectSelected.length > 0) breakdownParts.push(`✗ Incorrect: ${incorrectSelected.join(', ')}`);
        if (missedTargets.length > 0) breakdownParts.push(`Missed: ${missedTargets.join(', ')}`);
        const creditNote =
          earnedMarks > 0
            ? `Partial credit capped at ${earnedMarks}/${maxMarks}.`
            : `All selections must include a correct choice to earn partial credit (0/${maxMarks}).`;
        feedback = `✗ Selected ${studentLetters.join(', ') || rawAnswerStr}, correct answer is ${multiTargetLetters.join(', ')} (${breakdownParts.join('; ')}). ${creditNote}`;
      }

      return {
        isHandled: true,
        earnedMarks,
        maxMarks,
        isCorrect: isExactMatch,
        matchType: 'mcq',
        feedback,
        matchedCriteria: isExactMatch ? [multiTargetLetters.join(', ')] : [],
        acceptedAnswers: [multiTargetLetters.join(', ')],
      };
    }

    // Single-Choice MCQ (only handled if an option index could be identified from mark scheme)
    const correctIdx = resolveMcqCorrectOptionIndex(question, subIndex);
    if (correctIdx >= 0) {
      let studentOptionIdx = -1;
      const userNum = Number(rawAnswerStr);

      if (!isNaN(userNum) && Number.isInteger(userNum) && userNum >= 0 && userNum < options.length) {
        studentOptionIdx = userNum;
      } else if (ARABIC_OPTION_TO_INDEX[rawAnswerStr] !== undefined) {
        studentOptionIdx = ARABIC_OPTION_TO_INDEX[rawAnswerStr];
      } else {
        // Check single letter, e.g. "C", "c", "(C)", "[C]", "C."
        const singleMatch = rawAnswerStr.match(/^[[(]?\s*([A-Za-z])\s*[\]).:]?$/);
        const singleArMatch = rawAnswerStr.match(/^[[(]?\s*([أإآابجددهـ])\s*[\]).:]?$/u);
        if (singleMatch) {
          studentOptionIdx = singleMatch[1].toUpperCase().charCodeAt(0) - 65;
        } else if (singleArMatch && ARABIC_OPTION_TO_INDEX[singleArMatch[1]] !== undefined) {
          studentOptionIdx = ARABIC_OPTION_TO_INDEX[singleArMatch[1]];
        } else {
          // Check "Option C", "Choice C", "C - text", "C: text", or "الخيار أ"
          const prefixMatch = rawAnswerStr.match(/^(?:Option|Choice)?\s*[:\-]?\s*([A-Za-z])\b/i);
          const prefixArMatch = rawAnswerStr.match(/^(?:الخيار|الإجابة)?\s*[:\-]?\s*([أإآابجددهـ])\b/u);
          if (prefixMatch) {
            studentOptionIdx = prefixMatch[1].toUpperCase().charCodeAt(0) - 65;
          } else if (prefixArMatch && ARABIC_OPTION_TO_INDEX[prefixArMatch[1]] !== undefined) {
            studentOptionIdx = ARABIC_OPTION_TO_INDEX[prefixArMatch[1]];
          } else {
            // Check if student answer matches any option text directly
            const isAr = isArabicText(rawAnswerStr);
            const cleanAns = isAr
              ? normalizeArabicText(rawAnswerStr).replace(/^[[(]?[أإآابجددهـ][\]).:\s-]+/u, '').trim()
              : rawAnswerStr.toLowerCase().replace(/^[[(]?[a-z][\]).:\s-]+/i, '').trim();

            for (let oIdx = 0; oIdx < options.length; oIdx++) {
              const optStr = String(options[oIdx]);
              const cleanOpt = isAr
                ? normalizeArabicText(optStr).replace(/^[[(]?[أإآابجددهـ][\]).:\s-]+/u, '').trim()
                : optStr.toLowerCase().replace(/^[[(]?[a-z][\]).:\s-]+/i, '').trim();
              if (cleanAns && cleanOpt && (cleanAns === cleanOpt || cleanOpt.includes(cleanAns) || cleanAns.includes(cleanOpt))) {
                studentOptionIdx = oIdx;
                break;
              }
            }
          }
        }
      }

      const isCorrect = studentOptionIdx === correctIdx;
      const correctLetter = String.fromCharCode(65 + correctIdx);
      const cleanCorrectOptText = stripInlineMarkdownImage(options[correctIdx] || '').trim();
      const correctOptionDisplay = cleanCorrectOptText || `Option ${correctLetter}`;
      const studentDisplay =
        studentOptionIdx >= 0 && studentOptionIdx < options.length
          ? `Option ${String.fromCharCode(65 + studentOptionIdx)}`
          : rawAnswerStr;

      return {
        isHandled: true,
        earnedMarks: isCorrect ? maxMarks : 0,
        maxMarks,
        isCorrect,
        matchType: 'mcq',
        feedback: isCorrect
          ? `✓ Correct choice: Option ${correctLetter}`
          : cleanCorrectOptText
            ? `✗ Selected ${studentDisplay}, correct answer is Option ${correctLetter} (${correctOptionDisplay})`
            : `✗ Selected ${studentDisplay}, correct answer is Option ${correctLetter}`,
        matchedCriteria: [`Option ${correctLetter}`],
        acceptedAnswers: cleanCorrectOptText ? [`Option ${correctLetter}`, correctOptionDisplay] : [`Option ${correctLetter}`],
      };
    }
  }

  // ─── 0. Inline Gap Fill (Cloze / Sentence Completion) Evaluation ─────────
  const qText = (subIndex !== undefined && question.sub_questions?.[subIndex]
    ? question.sub_questions[subIndex].question_text
    : (typeof question.question_text === 'string' ? question.question_text : '')) || '';

  const parsedGapSegments = parseGapSegments(qText).filter((s) => s.type === 'gap');
  const isGapFillStyle = question.question_style === 'Fill in the Blank' || hasInlineGaps(qText);

  // Detect IELTS word/number limit rules (e.g. "ONE WORD ONLY", "ONE WORD AND/OR A NUMBER", "NO MORE THAN TWO WORDS")
  const parseIeltsWordLimit = (stemText: string): { maxWords: number; allowNumbers: boolean } | null => {
    const clean = stemText.replace(/\*\*/g, '');
    if (/\bONE\s+WORD\s+AND\/OR\s+(?:A\s+)?NUMBER\b/i.test(clean)) {
      return { maxWords: 1, allowNumbers: true };
    }
    if (/\bONE\s+WORD\s+ONLY\b/i.test(clean)) {
      return { maxWords: 1, allowNumbers: false };
    }
    const noMore = clean.match(/\bNO\s+MORE\s+THAN\s+(ONE|TWO|THREE|\d+)\s+WORDS?(\s+AND\/OR\s+(?:A\s+)?NUMBERS?)?/i);
    if (noMore) {
      const wordMap: Record<string, number> = { one: 1, two: 2, three: 3 };
      const limit = wordMap[noMore[1].toLowerCase()] || parseInt(noMore[1], 10) || 1;
      return { maxWords: limit, allowNumbers: Boolean(noMore[2]) };
    }
    return null;
  };

  const checkIeltsWordLimit = (ans: string, limit: { maxWords: number; allowNumbers: boolean }): boolean => {
    const tokens = ans.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return false;
    const isNumToken = (t: string) => /^[£$€]?\d+(?:[.,:]\d+)?%?$/.test(t);
    const numCount = tokens.filter(isNumToken).length;
    const wordCount = tokens.length - numCount;
    if (!limit.allowNumbers && numCount > 0) return false;
    if (limit.allowNumbers && numCount > 1) return false;
    return wordCount <= limit.maxWords;
  };

  if (isGapFillStyle) {
    const gapExpectedMap = extractGapExpectedMap(question, subIndex);
    const gapKeys = Object.keys(gapExpectedMap);
    const ieltsLimit = parseIeltsWordLimit(qText);

    if (gapKeys.length > 0) {
      const studentGapAnswers = parseStudentGapAnswers(rawAnswerStr);
      let correctGaps = 0;
      const totalGaps = gapKeys.length;
      const feedbackParts: string[] = [];
      const matchedCriteria: string[] = [];

      for (const gNum of gapKeys) {
        const expectedList = gapExpectedMap[gNum] || [];
        const studentAns = (studentGapAnswers[gNum] || studentGapAnswers[`gap_${gNum}`] || '').trim();
        const segForGap = parsedGapSegments.find((s) => String(s.gapNum) === String(gNum));
        const isClosedChoiceGap = Boolean(segForGap?.choices && segForGap.choices.length >= 2);
        const withinLimit = !ieltsLimit || !studentAns || checkIeltsWordLimit(studentAns, ieltsLimit);

        const isMatch = withinLimit && expectedList.some((exp) => {
          if (!studentAns) return false;
          const normS = studentAns.toLowerCase().replace(/^['"]|['"]$/g, '').trim();
          const normE = exp.toLowerCase().replace(/^['"]|['"]$/g, '').trim();
          if (normS === normE) return true;
          // Closed-set dropdown choices and strict IELTS word-limit gaps forbid fuzzy typo/substring matching
          if (isClosedChoiceGap || ieltsLimit) {
            const numRes = isNumericEquivalent(studentAns, exp);
            return numRes.isMatch;
          }
          if (isChemicalEquivalent(studentAns, exp)) return true;
          if (isKeywordMatch(studentAns, [exp])) return true;
          const numRes = isNumericEquivalent(studentAns, exp);
          return numRes.isMatch;
        });

        if (isMatch) {
          correctGaps++;
          feedbackParts.push(`✓ [${gNum}] ${studentAns}`);
          matchedCriteria.push(`[${gNum}] ${studentAns}`);
        } else if (studentAns && !withinLimit) {
          feedbackParts.push(`✗ [${gNum}] "${studentAns}" exceeds word/number limit (Expected: ${expectedList.join(' / ')})`);
        } else {
          feedbackParts.push(`✗ [${gNum}] ${studentAns ? `"${studentAns}"` : '(blank)'} (Expected: ${expectedList.join(' / ')})`);
        }
      }

      const earnedMarks = Math.round((correctGaps / totalGaps) * maxMarks);
      const isAllCorrect = correctGaps === totalGaps;

      return {
        isHandled: true,
        earnedMarks,
        maxMarks,
        isCorrect: isAllCorrect,
        matchType: 'keyword',
        feedback: isAllCorrect
          ? `✓ All ${totalGaps} blanks correct: ${feedbackParts.join('; ')}`
          : `${earnedMarks > 0 ? `Partial credit (${earnedMarks}/${maxMarks} mark${maxMarks !== 1 ? 's' : ''}): ` : '✗ '}${feedbackParts.join('; ')}`,
        matchedCriteria,
        acceptedAnswers: gapKeys.map((k) => `[${k}] ${(gapExpectedMap[k] || []).join(' / ')}`),
      };
    }
  }

  // ─── 0B. Interactive Fillable Data Table Cell Evaluation ─────────────────
  const tableBlankTargets = resolveDataTableTargetsForEval(question, subIndex);
  if (tableBlankTargets.length > 0) {
    const cellMap = parseTableCellAnswers(rawAnswerStr);
    const hasMappedKeys = Object.keys(cellMap).length > 0;
    const fallbackAcceptable = extractAcceptableAnswers(question, subIndex);

    let correctCells = 0;
    let missingKey = false;
    const feedbackParts: string[] = [];
    const matchedCriteria: string[] = [];

    for (const target of tableBlankTargets) {
      const studentCellVal = (
        hasMappedKeys
          ? (cellMap[target.cellKey] ?? '')
          : tableBlankTargets.length === 1
            ? rawAnswerStr
            : ''
      ).trim();

      const expectedOptions: string[] = [];
      if (target.expectedAnswer) {
        target.expectedAnswer
          .split(/\s*[/;|]\s*|\s+OR\s+/i)
          .map((s) => s.trim())
          .filter(Boolean)
          .forEach((s) => expectedOptions.push(s));
      } else if (tableBlankTargets.length === 1 && fallbackAcceptable.length > 0) {
        expectedOptions.push(...fallbackAcceptable);
      }

      if (expectedOptions.length === 0) {
        missingKey = true;
        break;
      }

      const isCellMatch = expectedOptions.some((exp) => {
        if (!studentCellVal) return false;
        if (studentCellVal.toLowerCase() === exp.toLowerCase()) return true;
        if (isChemicalEquivalent(studentCellVal, exp)) return true;
        if (isKeywordMatch(studentCellVal, [exp])) return true;
        const numRes = isNumericEquivalent(studentCellVal, exp);
        return numRes.isMatch;
      });

      const cellLabel = `${target.tableId} (${target.rowLabel}, ${target.colHeader})`;
      if (isCellMatch) {
        correctCells++;
        feedbackParts.push(`✓ ${cellLabel}: ${studentCellVal}`);
        matchedCriteria.push(`${cellLabel}: ${studentCellVal}`);
      } else {
        feedbackParts.push(
          `✗ ${cellLabel}: ${studentCellVal ? `"${studentCellVal}"` : '(blank)'} (Expected: ${expectedOptions.join(' / ')})`
        );
      }
    }

    if (!missingKey) {
      const earnedMarks = Math.round((correctCells / tableBlankTargets.length) * maxMarks);
      const isAllCorrect = correctCells === tableBlankTargets.length;
      return {
        isHandled: true,
        earnedMarks,
        maxMarks,
        isCorrect: isAllCorrect,
        matchType: 'numeric',
        feedback: isAllCorrect
          ? `✓ All ${tableBlankTargets.length} table cell${tableBlankTargets.length > 1 ? 's' : ''} correct: ${feedbackParts.join('; ')}`
          : `${earnedMarks > 0 ? `Partial credit (${earnedMarks}/${maxMarks} mark${maxMarks !== 1 ? 's' : ''}): ` : '✗ '}${feedbackParts.join('; ')}`,
        matchedCriteria,
        acceptedAnswers: tableBlankTargets.map((t) => t.expectedAnswer || '').filter(Boolean),
      };
    }
  }

  const acceptableList = extractAcceptableAnswers(question, subIndex);

  if (acceptableList.length === 0) {
    return {
      isHandled: false,
      earnedMarks: 0,
      maxMarks,
      isCorrect: false,
      matchType: 'unhandled',
      feedback: 'No reference mark scheme available for deterministic evaluation.',
    };
  }

  // A. Check Chemical Formula / Synonym Equivalence on Cleaned Targets
  for (const target of acceptableList) {
    const { target: cleanedTarget } = cleanMarkSchemeClause(target);
    if (isChemicalEquivalent(rawAnswerStr, target) || (cleanedTarget && isChemicalEquivalent(rawAnswerStr, cleanedTarget))) {
      return {
        isHandled: true,
        earnedMarks: maxMarks,
        maxMarks,
        isCorrect: true,
        matchType: 'formula',
        feedback: `✓ Correct chemical formula / substance name (${cleanedTarget || target})`,
        matchedCriteria: [cleanedTarget || target],
        acceptedAnswers: acceptableList,
      };
    }
  }

  // B. Check Numerical Calculation Match
  const isStudentNumeric = parseNumericWithUnit(rawAnswerStr) !== null;
  if (isStudentNumeric) {
    for (const target of acceptableList) {
      const { target: cleanedTarget } = cleanMarkSchemeClause(target);
      const numResult = isNumericEquivalent(rawAnswerStr, target) || (cleanedTarget ? isNumericEquivalent(rawAnswerStr, cleanedTarget) : { isMatch: false, details: '' });
      if (numResult.isMatch) {
        return {
          isHandled: true,
          earnedMarks: maxMarks,
          maxMarks,
          isCorrect: true,
          matchType: 'numeric',
          feedback: `✓ Correct numerical calculation: ${rawAnswerStr} (${numResult.details})`,
          matchedCriteria: [cleanedTarget || target],
          acceptedAnswers: acceptableList,
        };
      }
    }

    const allTargetsNumeric =
      acceptableList.length > 0 &&
      acceptableList.every((t) => {
        const cleaned = cleanMarkSchemeClause(t).target || t;
        return parseNumericWithUnit(cleaned) !== null;
      });
    if (allTargetsNumeric) {
      return {
        isHandled: true,
        earnedMarks: 0,
        maxMarks,
        isCorrect: false,
        matchType: 'numeric',
        feedback: `✗ Incorrect numerical value: ${rawAnswerStr} (expected ${cleanMarkSchemeClause(acceptableList[0]).target || acceptableList[0]})`,
        matchedCriteria: [],
        acceptedAnswers: acceptableList,
      };
    }
  }

  // C. Multi-Point / Multi-Clause Matching (e.g. "state at t1: liquid [1]; state at T2: solid [1]" or table matching)
  const candidateTargets: string[] = [...acceptableList];
  if (Array.isArray(question.mark_scheme?.marking_points) && question.mark_scheme.marking_points.length >= 2) {
    candidateTargets.push(question.mark_scheme.marking_points.join('; '));
  }
  if (Array.isArray(question.mark_scheme?.acceptable_answers) && question.mark_scheme.acceptable_answers.length >= 2) {
    candidateTargets.push(question.mark_scheme.acceptable_answers.join('; '));
  }

  let bestMultiRes: {
    res: ReturnType<typeof evaluateMultiPointAnswer>;
    targetPoints: MarkSchemeTargetPoint[];
  } | null = null;

  for (const targetStr of candidateTargets) {
    const targetPoints = parseMarkSchemeTargetPoints(targetStr);
    if (targetPoints.length >= 2) {
      const multiRes = evaluateMultiPointAnswer(rawAnswerStr, targetPoints, question, subIndex);
      if (multiRes.isAllMatched) {
        return {
          isHandled: true,
          earnedMarks: maxMarks,
          maxMarks,
          isCorrect: true,
          matchType: 'keyword',
          feedback: `✓ All ${multiRes.totalPoints} criteria correctly matched: ${multiRes.feedbackSummary}`,
          matchedCriteria: multiRes.matchedPoints,
          acceptedAnswers: [multiRes.feedbackSummary],
        };
      }

      if (!bestMultiRes || multiRes.matchedCount > bestMultiRes.res.matchedCount) {
        bestMultiRes = { res: multiRes, targetPoints };
      }
    }
  }

  if (bestMultiRes && (bestMultiRes.res.matchedCount > 0 || bestMultiRes.targetPoints.some((p) => p.label))) {
    if (question.question_style === 'Table Choice' && bestMultiRes.res.totalPoints > 0) {
      const partialMarks =
        Math.round(((bestMultiRes.res.matchedCount / bestMultiRes.res.totalPoints) * maxMarks) * 100) / 100;
      return {
        isHandled: true,
        earnedMarks: partialMarks,
        maxMarks,
        isCorrect: false,
        matchType: 'keyword',
        feedback: `Partial match (${bestMultiRes.res.matchedCount}/${bestMultiRes.res.totalPoints} rows correct). Expected: ${bestMultiRes.res.feedbackSummary}`,
        matchedCriteria: bestMultiRes.res.matchedPoints,
        acceptedAnswers: [bestMultiRes.res.feedbackSummary],
      };
    }
    return {
      isHandled: true,
      earnedMarks: 0,
      maxMarks,
      isCorrect: false,
      matchType: 'keyword',
      feedback: `✗ Incomplete match (${bestMultiRes.res.matchedCount}/${bestMultiRes.res.totalPoints} correct). All selections must be correct to earn marks (0/${maxMarks}). Expected: ${bestMultiRes.res.feedbackSummary}`,
      matchedCriteria: bestMultiRes.res.matchedPoints,
      acceptedAnswers: [bestMultiRes.res.feedbackSummary],
    };
  }

  // D. Check Short Keyword / Term Match
  const isShortAnswer = acceptableList.some((a) => a.split(/\s+/).length <= 6);
  if (isShortAnswer && rawAnswerStr.split(/\s+/).length <= 8) {
    const cleanedTargets = acceptableList.map((a) => cleanMarkSchemeClause(a).target).filter(Boolean);
    if (isKeywordMatch(rawAnswerStr, acceptableList) || isKeywordMatch(rawAnswerStr, cleanedTargets)) {
      return {
        isHandled: true,
        earnedMarks: maxMarks,
        maxMarks,
        isCorrect: true,
        matchType: 'keyword',
        feedback: `✓ Correct answer: ${cleanedTargets[0] || acceptableList[0]}`,
        matchedCriteria: cleanedTargets.length > 0 ? cleanedTargets : acceptableList,
        acceptedAnswers: acceptableList,
      };
    }
  }

  // E. If maxMarks == 1 and student gave a short response that didn't match any accepted criteria
  if (maxMarks === 1 && rawAnswerStr.split(/\s+/).length <= 4) {
    const cleaned = cleanMarkSchemeClause(acceptableList[0]).target || acceptableList[0];
    return {
      isHandled: true,
      earnedMarks: 0,
      maxMarks: 1,
      isCorrect: false,
      matchType: 'keyword',
      feedback: `Incorrect. Expected: ${cleaned}`,
      acceptedAnswers: acceptableList,
    };
  }

  // F. For multi-mark complex descriptive explanations (2-6 marks), pass to AI grader
  return {
    isHandled: false,
    earnedMarks: 0,
    maxMarks,
    isCorrect: false,
    matchType: 'unhandled',
    feedback: 'Complex descriptive question: requires mark scheme criteria evaluation.',
    acceptedAnswers: acceptableList,
  };
}

// ─── Full Submission Deterministic Re-Grading & Auto-Grading ──────────────────

export interface DeterministicSubmissionGradeOptions {
  /**
   * When true (used by automatic background grading on ingestion), questions that
   * have already been resolved (i.e. have a resolved correctAnswer and are no longer
   * 'Awaiting examiner AI evaluation') keep their existing result so manual teacher
   * overrides on MCQ/deterministic items are never overwritten automatically.
   */
  onlyUnresolved?: boolean;
}

export interface DeterministicSubmissionGradeSummary {
  updatedSub: StudentSubmission;
  preservedCount: number;
  changed: boolean;
}

/**
 * Pure, idempotent deterministic submission grader shared by manual "Re-Grade MCQ"
 * and automatic background grading on teacher-side results ingestion.
 *
 * When a student submits in Exam Mode, `sanitizeQuestionsForStudent()` strips
 * `mark_scheme` from the candidate payload so `StudentQuizRunner` saves provisional
 * 0-mark rows with `correctAnswer: 'See mark scheme'` and
 * `aiFeedback: 'Awaiting examiner AI evaluation'`. Evaluating the submission against
 * the teacher's full master `questions` scores all MCQ and deterministic items,
 * populates the true model answers, preserves any existing AI/manual descriptive
 * marks via `chooseRegradeMarks()`, and reports `changed: boolean` so callers only
 * persist to Supabase when marks, model answers, or status actually change.
 */
export function gradeSubmissionDeterministically(
  sub: StudentSubmission,
  questions: Question[],
  quizTotalMarks?: number,
  options?: DeterministicSubmissionGradeOptions
): DeterministicSubmissionGradeSummary {
  const onlyUnresolved = Boolean(options?.onlyUnresolved);
  const rawAnswers = sub.rawAnswers || {};
  const answersById = sub.forensics?.answersByQuestionId;
  let earnedMarks = 0;
  let preservedCount = 0;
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
    let feedback: string | undefined;
    let gradingMethod: QuestionSubmissionResult['gradingMethod'] = 'deterministic';
    const subResults: any[] = [];

    const prevResult = sub.questionResults?.find((r) => r.questionId === q.id) || sub.questionResults?.[idx];
    const resolvedModelAnswer = resolveQuestionModelAnswer(q);
    const isMcq =
      q.question_style === 'Multiple Choice' ||
      q.question_style === 'Multiple Select' ||
      Boolean(q.options && q.options.length > 0 && q.question_style !== 'Structured' && q.question_style !== 'Table Choice');

    if (q.sub_questions && q.sub_questions.length > 0 && !isMcq) {
      let totalSubEarned = 0;
      const tableOwnerSubIdx = findTableCompletionSubIndex(q);
      const rawTableAns = resolveStoredAnswer({
        rawAnswers,
        answersByQuestionId: answersById,
        questionId: q.id,
        subId: 'table',
        index: idx,
      });
      const hasTableVal = Object.values(parseTableCellAnswers(rawTableAns)).some(Boolean);

      for (let sqIdx = 0; sqIdx < q.sub_questions.length; sqIdx++) {
        const sq = q.sub_questions[sqIdx];
        let subAns = resolveStoredAnswer({
          rawAnswers,
          answersByQuestionId: answersById,
          questionId: q.id,
          subId: sq.sub_id,
          index: idx,
          subIndex: sqIdx,
        });
        if ((subAns === undefined || subAns === '') && sqIdx === tableOwnerSubIdx && hasTableVal && rawTableAns !== undefined) {
          subAns = rawTableAns;
        }
        const previousSub =
          prevResult?.subQuestionResults?.find((sr: any) => sr.subId === sq.sub_id) ||
          prevResult?.subQuestionResults?.[sqIdx];
        if (subAns === undefined || subAns === '') {
          if (previousSub?.studentAnswer !== undefined && previousSub.studentAnswer !== '') {
            subAns = previousSub.studentAnswer;
          } else {
            subAns = '';
          }
        }
        const subMarks = sq.marks || 1;

        const isManualSub = Boolean(previousSub?.manualOverride);
        const isSubUnresolved =
          !previousSub ||
          previousSub.feedback === 'Awaiting examiner AI evaluation' ||
          !prevResult?.correctAnswer ||
          prevResult.correctAnswer === 'See mark scheme';

        if ((isManualSub || (onlyUnresolved && !isSubUnresolved)) && previousSub) {
          preservedCount++;
          const keptEarned = Number(previousSub.earnedMarks) || 0;
          totalSubEarned += keptEarned;
          subResults.push({
            ...previousSub,
            subId: sq.sub_id,
            questionText: sq.question_text,
            studentAnswer: subAns,
            earnedMarks: keptEarned,
            maxMarks: subMarks,
            isCorrect: Boolean(previousSub.isCorrect),
            feedback: previousSub.feedback,
            manualOverride: previousSub.manualOverride,
          });
          continue;
        }

        const det = gradeDeterministicAnswer(subAns, q, sqIdx);
        const kept = chooseRegradeMarks(det, previousSub);
        if (kept.preserved && previousSub) preservedCount++;
        const roundedSubEarned = roundMark(kept.earnedMarks);
        totalSubEarned = roundMark(totalSubEarned + roundedSubEarned);
        subResults.push({
          ...(previousSub || {}),
          subId: sq.sub_id,
          questionText: sq.question_text,
          studentAnswer: subAns,
          earnedMarks: roundedSubEarned,
          maxMarks: subMarks,
          isCorrect: kept.isCorrect,
          feedback: kept.feedback ?? det.feedback,
          manualOverride: previousSub?.manualOverride,
        });
      }
      qEarned = roundMark(Math.min(totalSubEarned, qMarks));
      isCorrect = qEarned === qMarks;
      feedback = prevResult?.aiFeedback === 'Awaiting examiner AI evaluation' ? undefined : prevResult?.aiFeedback;
      const anyManualSub = subResults.some((sr) => Boolean(sr.manualOverride));
      const keepParentManual = Boolean(
        prevResult?.manualOverride || prevResult?.gradingMethod === 'teacher' || anyManualSub
      );
      gradingMethod = keepParentManual ? 'teacher' : (prevResult?.gradingMethod || 'deterministic');

      earnedMarks = roundMark(earnedMarks + qEarned);
      topicBreakdown[top].earnedMarks = roundMark(topicBreakdown[top].earnedMarks + qEarned);

      qResults.push({
        ...(prevResult || {}),
        questionId: q.id,
        questionNumber: idx + 1,
        questionText: q.question_text,
        options: q.options || undefined,
        topic: top,
        maxMarks: qMarks,
        earnedMarks: qEarned,
        isCorrect,
        studentAnswer:
          resolveStoredAnswer({
            rawAnswers,
            answersByQuestionId: answersById,
            questionId: q.id,
            index: idx,
          }) ?? prevResult?.studentAnswer ?? '',
        correctAnswer: resolvedModelAnswer,
        misconceptions: (q as any).metadata?.misconceptions || (q as any).misconceptions || prevResult?.misconceptions || [],
        aiFeedback: feedback,
        gradingMethod,
        manualOverride: keepParentManual ? true : prevResult?.manualOverride,
        subQuestionResults: subResults.length > 0 ? subResults : undefined,
      });
    } else {
      let userAns = resolveStoredAnswer({
        rawAnswers,
        answersByQuestionId: answersById,
        questionId: q.id,
        index: idx,
      });
      if (userAns === undefined || userAns === '') {
        if (prevResult?.studentAnswer !== undefined && prevResult.studentAnswer !== '') {
          userAns = prevResult.studentAnswer;
        } else {
          userAns = '';
        }
      }

      const isManualQuestion = Boolean(prevResult?.manualOverride || prevResult?.gradingMethod === 'teacher');
      const isQuestionUnresolved =
        !prevResult ||
        prevResult.aiFeedback === 'Awaiting examiner AI evaluation' ||
        !prevResult.correctAnswer ||
        prevResult.correctAnswer === 'See mark scheme';

      if ((isManualQuestion || (onlyUnresolved && !isQuestionUnresolved)) && prevResult) {
        preservedCount++;
        qEarned = roundMark(prevResult.earnedMarks);
        isCorrect = Boolean(prevResult.isCorrect);
        feedback = prevResult.aiFeedback;
        gradingMethod = isManualQuestion
          ? (prevResult.gradingMethod || 'teacher')
          : (prevResult.gradingMethod || (isMcq ? 'mcq' : 'deterministic'));
      } else {
        const det = gradeDeterministicAnswer(userAns, q);
        const kept = chooseRegradeMarks(det, prevResult);
        if (kept.preserved && prevResult) preservedCount++;
        qEarned = roundMark(kept.earnedMarks);
        isCorrect = kept.isCorrect;
        feedback = kept.feedback;
        gradingMethod = kept.preserved
          ? (prevResult?.gradingMethod || 'deterministic')
          : (det.matchType === 'mcq' ? 'mcq' : 'deterministic');
      }

      earnedMarks = roundMark(earnedMarks + qEarned);
      topicBreakdown[top].earnedMarks = roundMark(topicBreakdown[top].earnedMarks + qEarned);

      qResults.push({
        ...(prevResult || {}),
        questionId: q.id,
        questionNumber: idx + 1,
        questionText: q.question_text,
        options: q.options || undefined,
        topic: top,
        maxMarks: qMarks,
        earnedMarks: qEarned,
        isCorrect,
        studentAnswer: userAns,
        correctAnswer: resolvedModelAnswer,
        misconceptions: (q as any).metadata?.misconceptions || (q as any).misconceptions || prevResult?.misconceptions || [],
        aiFeedback: feedback,
        gradingMethod,
        manualOverride: isManualQuestion ? true : prevResult?.manualOverride,
        subQuestionResults: undefined,
      });
    }
  }

  Object.keys(topicBreakdown).forEach((top) => {
    const item = topicBreakdown[top];
    item.percentage = item.totalMarks > 0 ? (item.earnedMarks / item.totalMarks) * 100 : 0;
  });

  const hasPendingDescriptive = qResults.some(
    (r) =>
      r.aiFeedback === 'Awaiting examiner AI evaluation' ||
      (r.subQuestionResults || []).some(
        (sr: any) => sr.feedback === 'Awaiting examiner AI evaluation'
      )
  );

  const hasManualTotalOverride = Boolean(sub.forensics?.manualTotalScoreOverride);
  const finalScore = hasManualTotalOverride ? roundMark(sub.score) : roundMark(earnedMarks);
  const finalTopicBreakdown = hasManualTotalOverride && sub.topicBreakdown ? sub.topicBreakdown : topicBreakdown;
  const totalQuizMarks = quizTotalMarks || sub.totalMarks;
  const nextPercentage = totalQuizMarks > 0 ? Math.round((finalScore / totalQuizMarks) * 100) : 100;
  const nextStatus =
    sub.status === 'published'
      ? 'published'
      : hasPendingDescriptive
        ? (sub.status || 'submitted')
        : 'graded';

  const prevResults = sub.questionResults || [];
  let changed =
    sub.score !== finalScore ||
    sub.totalMarks !== totalQuizMarks ||
    sub.percentage !== nextPercentage ||
    (sub.status || 'submitted') !== nextStatus ||
    prevResults.length !== qResults.length;

  if (!changed) {
    for (let i = 0; i < qResults.length; i++) {
      const prev = prevResults[i];
      const next = qResults[i];
      if (
        !prev ||
        prev.questionId !== next.questionId ||
        Number(prev.earnedMarks || 0) !== Number(next.earnedMarks || 0) ||
        Boolean(prev.isCorrect) !== Boolean(next.isCorrect) ||
        String(prev.correctAnswer || '') !== String(next.correctAnswer || '') ||
        String(prev.aiFeedback || '') !== String(next.aiFeedback || '') ||
        String(prev.gradingMethod || '') !== String(next.gradingMethod || '')
      ) {
        changed = true;
        break;
      }
      const prevSubs = prev.subQuestionResults || [];
      const nextSubs = next.subQuestionResults || [];
      if (prevSubs.length !== nextSubs.length) {
        changed = true;
        break;
      }
      for (let j = 0; j < nextSubs.length; j++) {
        const ps = prevSubs[j];
        const ns = nextSubs[j];
        if (
          !ps ||
          Number(ps.earnedMarks || 0) !== Number(ns.earnedMarks || 0) ||
          Boolean(ps.isCorrect) !== Boolean(ns.isCorrect) ||
          String(ps.feedback || '') !== String(ns.feedback || '')
        ) {
          changed = true;
          break;
        }
      }
      if (changed) break;
    }
  }

  const updatedSub: StudentSubmission = {
    ...sub,
    score: finalScore,
    totalMarks: totalQuizMarks,
    percentage: nextPercentage,
    questionResults: qResults,
    topicBreakdown: finalTopicBreakdown,
    status: nextStatus,
    updatedAt: changed ? new Date().toISOString() : sub.updatedAt,
  };

  return {
    updatedSub,
    preservedCount,
    changed,
  };
}
