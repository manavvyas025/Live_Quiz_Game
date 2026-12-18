'use strict';
/**
 * Quiz game engine.
 *
 * Pure, synchronous, transport-agnostic. The server owns the clock: every
 * timing decision (is the window open? how fast was this answer?) is made
 * here using `now()`, never using anything the client tells us.
 *
 * `now` is injectable so tests can drive time deterministically.
 */
const crypto = require('crypto');

const PHASE = Object.freeze({
  LOBBY: 'lobby', // players joining, no question yet
  QUESTION: 'question', // a question is scheduled or open for answers
  REVEAL: 'reveal', // answer window closed, results + leaderboard shown
  ENDED: 'ended', // quiz finished, final leaderboard
});

const DEFAULT_CONFIG = Object.freeze({
  questionMs: 10_000, // answer window
  leadMs: 1_000, // question is sent this long before it opens, so every client can show it at the same instant
  graceMs: 400, // network tolerance after the deadline (clients lock their UI at the deadline itself)
  maxPoints: 1_000, // instant correct answer
  minPoints: 500, // correct answer at the last moment
  leaderboardSize: 10,
  maxNameLength: 24,
});

class GameError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

const token = () => crypto.randomBytes(18).toString('base64url');
const id = () => crypto.randomBytes(8).toString('hex');

function validateQuestions(questions) {
  if (!Array.isArray(questions) || questions.length === 0) {
    throw new GameError('bad_questions', 'A quiz needs at least one question');
  }
  return questions.map((q, i) => {
    const text = typeof q.text === 'string' ? q.text.trim() : '';
    const options = Array.isArray(q.options) ? q.options.map((o) => String(o).trim()) : [];
    const correct = Number(q.correct);
    if (!text) throw new GameError('bad_questions', `Question ${i + 1} has no text`);
    if (options.length < 2 || options.length > 6 || options.some((o) => !o)) {
      throw new GameError('bad_questions', `Question ${i + 1} needs 2-6 non-empty options`);
    }
    if (!Number.isInteger(correct) || correct < 0 || correct >= options.length) {
      throw new GameError('bad_questions', `Question ${i + 1} has an invalid correct option`);
    }
    return { id: id(), text, options, correct };
  });
}

class Quiz {
  constructor({ code, title, questions, now = Date.now, config = {} }) {
    this.code = code;
    this.title = (title || 'Live Quiz').trim().slice(0, 80);
    this.questions = validateQuestions(questions);
    this.now = now;
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.hostToken = token();

    this.phase = PHASE.LOBBY;
    this.index = -1; // index of current / last question
    this.current = null; // { question, startsAt, endsAt, answers: Map<playerId, answer> }
    this.lastResults = null; // public results of the last closed question

    this.players = new Map(); // playerId -> player
    this.byName = new Map(); // lowercased name -> playerId
    this.joinSeq = 0;
    this.leaderboard = []; // sorted array of players, recomputed when a question closes
    this.rankOf = new Map(); // playerId -> 1-based rank
  }

  // ---------------------------------------------------------------- players

  join(rawName) {
    const name = String(rawName || '').trim().replace(/\s+/g, ' ').slice(0, this.config.maxNameLength);
    if (!name) throw new GameError('bad_name', 'Please enter a name');
    if (this.phase === PHASE.ENDED) throw new GameError('quiz_ended', 'This quiz has ended');
    const key = name.toLowerCase();
    if (this.byName.has(key)) throw new GameError('name_taken', 'That name is taken, pick another');

    const player = {
      id: id(),
      token: token(),
      name,
      score: 0,
      correctCount: 0,
      totalCorrectMs: 0, // tie-breaker: total time taken on correct answers
      joinSeq: this.joinSeq++,
      answers: new Map(), // questionId -> { choice, receivedAt, elapsedMs, correct, points }
      connected: true,
    };
    this.players.set(player.id, player);
    this.byName.set(key, player.id);
    this.rankOf.set(player.id, this.players.size); // last until the next leaderboard
    return player;
  }

  /** Re-authenticate a returning player. Constant-time token compare. */
  resume(playerId, playerToken) {
    const p = this.players.get(String(playerId));
    if (!p || typeof playerToken !== 'string') throw new GameError('unknown_player', 'Session not found, please join again');
    const a = Buffer.from(p.token);
    const b = Buffer.from(playerToken);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      throw new GameError('unknown_player', 'Session not found, please join again');
    }
    return p;
  }

  /**
   * A player leaves on purpose. In the lobby they are removed completely and
   * their name is freed. Once the game has started their score stays on the
   * leaderboard (results already published stay true), but their session
   * token is revoked so the old device can't resume.
   */
  leave(playerId) {
    const p = this.players.get(playerId);
    if (!p) return null;
    if (this.phase === PHASE.LOBBY) {
      this.players.delete(p.id);
      this.byName.delete(p.name.toLowerCase());
      this.rankOf.delete(p.id);
    } else {
      p.token = token();
      p.left = true;
    }
    p.connected = false;
    return p;
  }

  checkHost(hostToken) {
    const a = Buffer.from(this.hostToken);
    const b = Buffer.from(String(hostToken || ''));
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new GameError('not_host', 'Not the host of this quiz');
  }

  // -------------------------------------------------------------- questions

  /**
   * Schedule the next question. It is broadcast now but opens at `startsAt`
   * (now + leadMs) so that every client, after clock sync, reveals it at the
   * same wall-clock instant regardless of its own network latency.
   */
  nextQuestion() {
    if (this.phase === PHASE.QUESTION) throw new GameError('question_open', 'Wait for the current question to close');
    if (this.phase === PHASE.ENDED) throw new GameError('quiz_ended', 'This quiz has ended');
    if (this.index + 1 >= this.questions.length) throw new GameError('no_more_questions', 'No questions left, end the quiz');

    this.index += 1;
    const startsAt = this.now() + this.config.leadMs;
    this.current = {
      question: this.questions[this.index],
      startsAt,
      endsAt: startsAt + this.config.questionMs,
      answers: new Map(),
      counts: new Array(this.questions[this.index].options.length).fill(0),
    };
    this.phase = PHASE.QUESTION;
    return this.publicQuestion();
  }

  /** When the server should close the window (deadline + network grace). */
  closesAt() {
    return this.current ? this.current.endsAt + this.config.graceMs : null;
  }

  /**
   * Record an answer. Rules, all enforced on the server clock:
   *  - only for the question that is currently open (stale question ids rejected)
   *  - not before it opens, not after deadline + grace
   *  - one answer per player per question; a retry of the *same* answer is an
   *    idempotent success (so a client can safely resend after a network blip),
   *    a *different* answer is rejected
   */
  submitAnswer(playerId, questionId, choice) {
    const p = this.players.get(playerId);
    if (!p) throw new GameError('unknown_player');
    const cur = this.current;
    if (this.phase !== PHASE.QUESTION || !cur || cur.question.id !== questionId) {
      throw new GameError('not_open', 'This question is closed');
    }
    const existing = cur.answers.get(playerId);
    if (existing) {
      if (existing.choice === choice) return { duplicate: true, answer: existing };
      throw new GameError('already_answered', 'You already answered this question');
    }
    const t = this.now();
    if (t < cur.startsAt) throw new GameError('too_early', 'The question has not opened yet');
    if (t > cur.endsAt + this.config.graceMs) throw new GameError('too_late', "Time's up");
    if (!Number.isInteger(choice) || choice < 0 || choice >= cur.question.options.length) {
      throw new GameError('bad_choice', 'Invalid option');
    }

    const elapsedMs = Math.min(t - cur.startsAt, this.config.questionMs);
    const answer = { choice, receivedAt: t, elapsedMs };
    cur.answers.set(playerId, answer);
    p.answers.set(questionId, answer);
    cur.counts[choice] += 1;
    return { duplicate: false, answer };
  }

  scoreFor(elapsedMs) {
    const { maxPoints, minPoints, questionMs } = this.config;
    const frac = Math.max(0, Math.min(1, elapsedMs / questionMs));
    return Math.round(maxPoints - (maxPoints - minPoints) * frac);
  }

  /**
   * Close the answer window, score everyone, rebuild the leaderboard.
   * Idempotent: safe to call from a timer and from a late answer check.
   */
  closeQuestion() {
    if (this.phase !== PHASE.QUESTION) return null;
    const cur = this.current;
    const q = cur.question;
    for (const [playerId, a] of cur.answers) {
      const p = this.players.get(playerId);
      a.correct = a.choice === q.correct;
      a.points = a.correct ? this.scoreFor(a.elapsedMs) : 0;
      if (a.correct) {
        p.score += a.points;
        p.correctCount += 1;
        p.totalCorrectMs += a.elapsedMs;
      }
    }
    this.rebuildLeaderboard();
    this.phase = PHASE.REVEAL;
    this.lastResults = {
      questionId: q.id,
      index: this.index,
      correct: q.correct,
      counts: cur.counts.slice(),
      answered: cur.answers.size,
      leaderboard: this.topN(),
      isLast: this.index === this.questions.length - 1,
    };
    return this.lastResults;
  }

  end() {
    if (this.phase === PHASE.QUESTION) this.closeQuestion();
    this.phase = PHASE.ENDED;
    return { leaderboard: this.topN(), totalPlayers: this.players.size };
  }

  // ------------------------------------------------------------ leaderboard

  /** Score desc, then faster total correct time, then who joined first. */
  rebuildLeaderboard() {
    this.leaderboard = [...this.players.values()].sort(
      (a, b) => b.score - a.score || a.totalCorrectMs - b.totalCorrectMs || a.joinSeq - b.joinSeq,
    );
    this.rankOf.clear();
    this.leaderboard.forEach((p, i) => this.rankOf.set(p.id, i + 1));
  }

  topN(n = this.config.leaderboardSize) {
    return this.leaderboard.slice(0, n).map((p) => ({
      rank: this.rankOf.get(p.id),
      name: p.name,
      score: p.score,
      correct: p.correctCount,
    }));
  }

  // ---------------------------------------------------------------- views

  /** What players see about a question: never the correct answer. */
  publicQuestion() {
    if (!this.current) return null;
    const { question, startsAt, endsAt } = this.current;
    return {
      id: question.id,
      index: this.index,
      total: this.questions.length,
      text: question.text,
      options: question.options,
      startsAt,
      endsAt,
    };
  }

  /** What one player gets about their own standing. */
  playerView(p) {
    const view = {
      playerId: p.id,
      name: p.name,
      score: p.score,
      rank: this.rankOf.get(p.id) || null,
      totalPlayers: this.players.size,
    };
    if (this.current) {
      const a = this.current.answers.get(p.id);
      if (a) {
        view.answer = { questionId: this.current.question.id, choice: a.choice };
        if (this.phase !== PHASE.QUESTION) {
          view.answer.correct = a.correct;
          view.answer.points = a.points;
        }
      }
    }
    return view;
  }

  /**
   * Full state a (re)connecting client needs to pick up exactly where it left
   * off: phase, the open question with its deadline, their own answer, last
   * results and the leaderboard.
   */
  snapshot(p) {
    const s = {
      code: this.code,
      title: this.title,
      phase: this.phase,
      totalQuestions: this.questions.length,
      index: this.index,
      playerCount: this.players.size,
      config: { questionMs: this.config.questionMs },
    };
    if (this.phase === PHASE.QUESTION) s.question = this.publicQuestion();
    if (this.phase === PHASE.REVEAL || this.phase === PHASE.ENDED) {
      s.question = this.publicQuestion();
      s.results = this.lastResults;
    }
    s.leaderboard = this.topN();
    if (p) s.you = this.playerView(p);
    return s;
  }

  hostSnapshot() {
    const s = this.snapshot(null);
    s.questions = this.questions.map((q) => ({ text: q.text, options: q.options, correct: q.correct }));
    s.connected = [...this.players.values()].filter((p) => p.connected).length;
    if (this.phase === PHASE.QUESTION) {
      s.answered = this.current.answers.size;
      s.counts = this.current.counts.slice();
    }
    return s;
  }
}

module.exports = { Quiz, GameError, PHASE, DEFAULT_CONFIG };
