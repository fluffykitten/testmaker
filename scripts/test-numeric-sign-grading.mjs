import assert from 'node:assert/strict';
import {
  gradeDeterministicAnswer,
  isChemicalEquivalent,
  isKeywordMatch,
  resolveQuestionModelAnswer,
} from '../src/services/deterministicGradingService.ts';

function makeStructuredQ(acceptableAnswers, overrides = {}) {
  return {
    id: 'q-num-test',
    question_number: '8a',
    question_text: 'Find j(-1).',
    question_style: 'Structured',
    marks: 1,
    topic: 'Algebra',
    mark_scheme: {
      acceptable_answers: acceptableAnswers,
      marking_points: acceptableAnswers,
    },
    ...overrides,
  };
}

// 1. Repro case: student "-1" vs mark scheme "1" must earn 0/1
{
  const res = gradeDeterministicAnswer('-1', makeStructuredQ(['1']));
  assert.equal(res.isHandled, true);
  assert.equal(res.isCorrect, false, 'Student "-1" must NOT match target "1"');
  assert.equal(res.earnedMarks, 0);
  assert.equal(res.matchType, 'numeric');
  console.log('PASS  NS-1: Signed mismatch "-1" vs "1" receives 0/1 (numeric)');
}

// 2. Other signed, decimal, and unit-bearing numeric mismatches must receive 0/1
for (const [student, target] of [
  ['-5', '5'],
  ['5', '-5'],
  ['-0.5', '0.5'],
  ['1.5', '15'],
  ['-10 cm', '10 cm'],
]) {
  const res = gradeDeterministicAnswer(student, makeStructuredQ([target]));
  assert.equal(res.isHandled, true, `${student} vs ${target} should be handled`);
  assert.equal(res.isCorrect, false, `${student} vs ${target} must NOT match`);
  assert.equal(res.earnedMarks, 0, `${student} vs ${target} must earn 0`);
  assert.equal(res.matchType, 'numeric');
}
console.log('PASS  NS-2: Signed, decimal & signed-unit mismatches all earn 0/1');

// 3. Valid numeric equivalents still pass
for (const [student, target] of [
  ['-1', '-1'],
  ['1', '1'],
  ['0.5', '0.50'],
  ['10 cm', '10 cm'],
]) {
  const res = gradeDeterministicAnswer(student, makeStructuredQ([target]));
  assert.equal(res.isHandled, true);
  assert.equal(res.isCorrect, true, `${student} vs ${target} should be correct`);
  assert.equal(res.earnedMarks, 1);
  assert.equal(res.matchType, 'numeric');
}
console.log('PASS  NS-3: Exact & equivalent numeric values earn 1/1');

// 4. Chemical equivalence and keyword guards
assert.equal(isChemicalEquivalent('-1', '1'), false);
assert.equal(isChemicalEquivalent('Fe2O3', '\\text{Fe}_2\\text{O}_3'), true);
assert.equal(isChemicalEquivalent('iron 3 oxide', 'Iron(III) oxide'), true);

const chemRes = gradeDeterministicAnswer('Fe2O3', makeStructuredQ(['\\text{Fe}_2\\text{O}_3'], { topic: 'Chemistry' }));
assert.equal(chemRes.isCorrect, true);
assert.equal(chemRes.matchType, 'formula');

assert.equal(isKeywordMatch('-1', ['1']), false);
assert.equal(isKeywordMatch('endothermic', ['endothermic']), true);
const kwRes = gradeDeterministicAnswer('endothermic', makeStructuredQ(['endothermic'], { topic: 'Energetics' }));
assert.equal(kwRes.isCorrect, true);
console.log('PASS  NS-4: Chemical formula & keyword matching remain intact for non-numeric answers');

// 5. Multi-part resolveQuestionModelAnswer resolves both per-part answers and aggregated parent display
const multiPartQ = {
  id: 'q-mp-1',
  question_number: '8',
  question_text: 'Given functions f, g, j...',
  question_style: 'Structured',
  marks: 3,
  topic: 'Algebra',
  mark_scheme: {},
  sub_questions: [
    {
      sub_id: '(a)',
      question_text: 'Find j(-1).',
      marks: 1,
      mark_scheme: { acceptable_answers: ['1'], marking_points: ['Substitute x=-1 -> 1'] },
    },
    {
      sub_id: '(b)',
      question_text: 'Find x when f(x)+g(x)=0.',
      marks: 2,
      mark_scheme: { acceptable_answers: ['x = 4'], marking_points: ['Solve equation to x = 4'] },
    },
  ],
};
assert.equal(resolveQuestionModelAnswer(multiPartQ, 0), '1');
assert.equal(resolveQuestionModelAnswer(multiPartQ, 1), 'x = 4');
assert.equal(resolveQuestionModelAnswer(multiPartQ), '(a) 1\n(b) x = 4');
console.log('PASS  NS-5: resolveQuestionModelAnswer returns concise per-part answers and combined multi-part summary');
