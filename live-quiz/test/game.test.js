'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Quiz, PHASE } = require('../src/game');

const QUESTIONS = [
  { text: 'Q1', options: ['a', 'b', 'c', 'd'], correct: 1 },
  { text: 'Q2', options: ['a', 'b'], correct: 0 },
];

function setup() {
  let t = 1_000_000;
  const clock = { now: () => t, advance: (ms) => (t += ms) };
  const quiz = new Quiz({ code: 'TEST', questions: QUESTIONS, now: clock.now });
  return { quiz, clock };
}

/** Open the next question and move the clock to its start. */
function open(quiz, clock) {
  const q = quiz.nextQuestion();
  clock.advance(quiz.config.leadMs);
  return q;
}

test('question payload never contains the correct answer', () => {
  const { quiz } = setup();
  const q = quiz.nextQuestion();
  assert.equal(q.correct, undefined);
  assert.ok(!JSON.stringify(quiz.snapshot(null)).includes('"correct":1'));
});

test('faster correct answers score more; wrong answers score zero', () => {
  const { quiz, clock } = setup();
  const fast = quiz.join('Fast');
  const slow = quiz.join('Slow');
  const wrong = quiz.join('Wrong');
  const q = open(quiz, clock);
  clock.advance(1000);
  quiz.submitAnswer(fast.id, q.id, 1);
  quiz.submitAnswer(wrong.id, q.id, 0);
  clock.advance(7000);
  quiz.submitAnswer(slow.id, q.id, 1);
  const r = quiz.closeQuestion();
  assert.equal(fast.score, 950);
  assert.equal(slow.score, 600);
  assert.equal(wrong.score, 0);
  assert.deepEqual(r.leaderboard.map((p) => p.name), ['Fast', 'Slow', 'Wrong']);
  assert.deepEqual(r.counts, [1, 2, 0, 0]);
});

test('a player cannot answer twice; resending the same answer is idempotent', () => {
  const { quiz, clock } = setup();
  const p = quiz.join('Ana');
  const q = open(quiz, clock);
  assert.equal(quiz.submitAnswer(p.id, q.id, 2).duplicate, false);
  assert.equal(quiz.submitAnswer(p.id, q.id, 2).duplicate, true); // network retry
  assert.throws(() => quiz.submitAnswer(p.id, q.id, 1), { code: 'already_answered' });
  quiz.closeQuestion();
  assert.equal(quiz.lastResults.counts[2], 1, 'counted once');
});

test('answers after the deadline (+ grace) are rejected', () => {
  const { quiz, clock } = setup();
  const ok = quiz.join('InGrace');
  const late = quiz.join('Late');
  const q = open(quiz, clock);
  clock.advance(quiz.config.questionMs + quiz.config.graceMs);
  quiz.submitAnswer(ok.id, q.id, 1); // exactly at the edge: still accepted
  clock.advance(1);
  assert.throws(() => quiz.submitAnswer(late.id, q.id, 1), { code: 'too_late' });
  quiz.closeQuestion();
  assert.equal(ok.score, quiz.config.minPoints, 'grace answers get minimum points, never a speed bonus');
});

test('answers before the question opens, after close, or for a stale question are rejected', () => {
  const { quiz, clock } = setup();
  const p = quiz.join('Ana');
  const q1 = quiz.nextQuestion();
  assert.throws(() => quiz.submitAnswer(p.id, q1.id, 1), { code: 'too_early' });
  clock.advance(quiz.config.leadMs);
  quiz.closeQuestion();
  assert.throws(() => quiz.submitAnswer(p.id, q1.id, 1), { code: 'not_open' });
  const q2 = open(quiz, clock);
  assert.throws(() => quiz.submitAnswer(p.id, q1.id, 1), { code: 'not_open' });
  assert.throws(() => quiz.submitAnswer(p.id, q2.id, 9), { code: 'bad_choice' });
});

test('closeQuestion is idempotent (does not double-score)', () => {
  const { quiz, clock } = setup();
  const p = quiz.join('Ana');
  const q = open(quiz, clock);
  quiz.submitAnswer(p.id, q.id, 1);
  quiz.closeQuestion();
  const score = p.score;
  assert.equal(quiz.closeQuestion(), null);
  assert.equal(p.score, score);
});

test('resume needs the right token and returns the same player with their score', () => {
  const { quiz, clock } = setup();
  const p = quiz.join('Ana');
  const q = open(quiz, clock);
  quiz.submitAnswer(p.id, q.id, 1);
  quiz.closeQuestion();
  assert.throws(() => quiz.resume(p.id, 'wrong-token'), { code: 'unknown_player' });
  const again = quiz.resume(p.id, p.token);
  assert.equal(again, p);
  const snap = quiz.snapshot(again);
  assert.equal(snap.phase, PHASE.REVEAL);
  assert.equal(snap.you.score, p.score);
  assert.equal(snap.you.answer.correct, true);
});

test('snapshot mid-question tells a reconnecting player they already answered', () => {
  const { quiz, clock } = setup();
  const p = quiz.join('Ana');
  const q = open(quiz, clock);
  quiz.submitAnswer(p.id, q.id, 3);
  const snap = quiz.snapshot(p);
  assert.equal(snap.phase, PHASE.QUESTION);
  assert.equal(snap.question.id, q.id);
  assert.deepEqual(snap.you.answer, { questionId: q.id, choice: 3 }); // no correctness leaked while open
});

test('ties are broken by total time on correct answers', () => {
  const { quiz, clock } = setup();
  const a = quiz.join('A');
  const b = quiz.join('B');
  const q = open(quiz, clock);
  quiz.submitAnswer(b.id, q.id, 1);
  quiz.submitAnswer(a.id, q.id, 1);
  quiz.closeQuestion();
  assert.equal(a.score, b.score);
  assert.deepEqual(quiz.topN().map((p) => p.name), ['A', 'B']); // equal time -> join order
});

test('names are unique (case-insensitive) and validated', () => {
  const { quiz } = setup();
  quiz.join('Ana');
  assert.throws(() => quiz.join('ana'), { code: 'name_taken' });
  assert.throws(() => quiz.join('   '), { code: 'bad_name' });
});

test('host flow guards: no next while open, no next past the end', () => {
  const { quiz, clock } = setup();
  open(quiz, clock);
  assert.throws(() => quiz.nextQuestion(), { code: 'question_open' });
  quiz.closeQuestion();
  open(quiz, clock);
  quiz.closeQuestion();
  assert.throws(() => quiz.nextQuestion(), { code: 'no_more_questions' });
  quiz.end();
  assert.equal(quiz.phase, PHASE.ENDED);
});

test('invalid question sets are refused', () => {
  assert.throws(() => new Quiz({ code: 'X', questions: [] }), { code: 'bad_questions' });
  assert.throws(() => new Quiz({ code: 'X', questions: [{ text: 'q', options: ['a'], correct: 0 }] }), { code: 'bad_questions' });
  assert.throws(() => new Quiz({ code: 'X', questions: [{ text: 'q', options: ['a', 'b'], correct: 5 }] }), { code: 'bad_questions' });
});
