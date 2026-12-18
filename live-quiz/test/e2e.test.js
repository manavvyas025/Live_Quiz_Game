'use strict';
/** End-to-end over real WebSockets, with a short answer window. */
const test = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');
const { createServer } = require('../src/server');

const CONFIG = { questionMs: 800, leadMs: 150, graceMs: 100 };
const QUESTIONS = [
  { text: 'Q1', options: ['a', 'b', 'c'], correct: 1 },
  { text: 'Q2', options: ['a', 'b'], correct: 0 },
];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let srv, url;
test.before(async () => {
  srv = createServer({ config: CONFIG, log: () => {} });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  url = `ws://127.0.0.1:${srv.server.address().port}`;
});
test.after(() => srv.close());

function client() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const inbox = [];
    const waiters = [];
    ws.on('message', (d) => {
      const m = JSON.parse(d);
      const i = waiters.findIndex((w) => w.pred(m));
      if (i >= 0) waiters.splice(i, 1)[0].resolve(m);
      else inbox.push(m);
    });
    const c = {
      ws,
      send: (m) => ws.send(JSON.stringify(m)),
      next(type, timeout = 3000) {
        const pred = (m) => m.type === type;
        const i = inbox.findIndex(pred);
        if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]);
        return new Promise((res, rej) => {
          const w = { pred, resolve: (m) => { clearTimeout(t); res(m); } };
          const t = setTimeout(() => { waiters.splice(waiters.indexOf(w), 1); rej(new Error(`timeout waiting for ${type}`)); }, timeout);
          waiters.push(w);
        });
      },
      close: () => new Promise((r) => { ws.once('close', r); ws.terminate(); }),
    };
    ws.once('open', () => resolve(c));
    ws.once('error', reject);
  });
}

async function newQuiz() {
  const host = await client();
  host.send({ type: 'create', title: 'T', questions: QUESTIONS });
  const created = await host.next('created');
  return { host, code: created.code, hostToken: created.hostToken };
}

async function join(code, name) {
  const c = await client();
  c.send({ type: 'join', code, name });
  const j = await c.next('joined');
  return { c, playerId: j.playerId, token: j.token };
}

async function waitOpen(q) {
  await sleep(Math.max(0, q.startsAt - Date.now()) + 20);
}

test('full game: everyone gets the question, answers scored, leaderboard pushed', async () => {
  const { host, code } = await newQuiz();
  const alice = await join(code, 'Alice');
  const bob = await join(code, 'Bob');

  host.send({ type: 'next' });
  const [qa, qb] = await Promise.all([alice.c.next('question'), bob.c.next('question')]);
  assert.equal(qa.question.id, qb.question.id);
  assert.equal(qa.question.startsAt, qb.question.startsAt, 'same reveal instant for all');
  assert.equal(qa.question.correct, undefined, 'correct answer not sent');

  await waitOpen(qa.question);
  alice.c.send({ type: 'answer', questionId: qa.question.id, choice: 1 });
  assert.equal((await alice.c.next('answer_ack')).duplicate, false);
  bob.c.send({ type: 'answer', questionId: qa.question.id, choice: 0 });
  await bob.c.next('answer_ack');

  const res = await alice.c.next('results');
  assert.equal(res.results.correct, 1);
  assert.equal(res.results.leaderboard[0].name, 'Alice');
  const you = await alice.c.next('you');
  assert.ok(you.you.score > 0);
  assert.equal(you.you.rank, 1);
  assert.equal((await bob.c.next('you')).you.score, 0);
  await Promise.all([host.close(), alice.c.close(), bob.c.close()]);
});

test('second answer and late answer are rejected over the wire', async () => {
  const { host, code } = await newQuiz();
  const p = await join(code, 'P');
  const late = await join(code, 'Late');
  host.send({ type: 'next' });
  const { question } = await p.c.next('question');
  await waitOpen(question);

  p.c.send({ type: 'answer', questionId: question.id, choice: 1 });
  await p.c.next('answer_ack');
  p.c.send({ type: 'answer', questionId: question.id, choice: 2 });
  assert.equal((await p.c.next('answer_rejected')).code, 'already_answered');

  await late.c.next('results'); // window closed
  late.c.send({ type: 'answer', questionId: question.id, choice: 1 });
  assert.equal((await late.c.next('answer_rejected')).code, 'not_open');
  await Promise.all([host.close(), p.c.close(), late.c.close()]);
});

test('a player who drops mid-question rejoins with score and answer intact', async () => {
  const { host, code } = await newQuiz();
  const p = await join(code, 'Dropper');

  // Q1: answer correctly
  host.send({ type: 'next' });
  let { question } = await p.c.next('question');
  await waitOpen(question);
  p.c.send({ type: 'answer', questionId: question.id, choice: 1 });
  await p.c.next('answer_ack');
  await p.c.next('results');
  const scoreAfterQ1 = (await p.c.next('you')).you.score;
  assert.ok(scoreAfterQ1 > 0);

  // Q2: answer, then the connection dies before results
  host.send({ type: 'next' });
  ({ question } = await p.c.next('question'));
  await waitOpen(question);
  p.c.send({ type: 'answer', questionId: question.id, choice: 0 });
  await p.c.next('answer_ack');
  await p.c.close();

  // reconnect while the question is still open
  const back = await client();
  back.send({ type: 'resume', code, playerId: p.playerId, token: p.token });
  const snap = (await back.next('joined')).state;
  assert.equal(snap.phase, 'question');
  assert.equal(snap.question.id, question.id);
  assert.equal(snap.you.score, scoreAfterQ1);
  assert.deepEqual(snap.you.answer, { questionId: question.id, choice: 0 });

  // resending the answer after reconnect is harmless
  back.send({ type: 'answer', questionId: question.id, choice: 0 });
  assert.equal((await back.next('answer_ack')).duplicate, true);

  await back.next('results');
  const final = (await back.next('you')).you;
  assert.ok(final.score > scoreAfterQ1, 'Q2 counted for the reconnected player');
  await Promise.all([host.close(), back.close()]);
});

test('resume with a bad token is refused; a second device replaces the first', async () => {
  const { host, code } = await newQuiz();
  const p = await join(code, 'Two');
  const evil = await client();
  evil.send({ type: 'resume', code, playerId: p.playerId, token: 'nope' });
  assert.equal((await evil.next('error')).code, 'unknown_player');

  const other = await client();
  const closed = new Promise((r) => p.c.ws.once('close', (codeNum) => r(codeNum)));
  other.send({ type: 'resume', code, playerId: p.playerId, token: p.token });
  await other.next('joined');
  assert.equal(await closed, 4000);
  await Promise.all([host.close(), evil.close(), other.close()]);
});

test('a player can leave: name freed in the lobby, old session cannot resume, can join another quiz', async () => {
  const { host, code } = await newQuiz();
  const p = await join(code, 'Leaver');
  p.c.send({ type: 'leave' });
  await p.c.next('left');

  // old token no longer works
  const again = await client();
  again.send({ type: 'resume', code, playerId: p.playerId, token: p.token });
  assert.equal((await again.next('error')).code, 'unknown_player');

  // same socket can join again, and the name is free again
  p.c.send({ type: 'join', code, name: 'Leaver' });
  const j = await p.c.next('joined');
  assert.equal(j.state.playerCount, 1);

  // after the game starts, leaving keeps the score on the board but revokes the session
  host.send({ type: 'next' });
  const { question } = await p.c.next('question');
  await waitOpen(question);
  p.c.send({ type: 'answer', questionId: question.id, choice: 1 });
  await p.c.next('answer_ack');
  p.c.send({ type: 'leave' });
  await p.c.next('left');
  const hostResults = await host.next('results');
  assert.equal(hostResults.results.leaderboard[0].name, 'Leaver');
  again.send({ type: 'resume', code, playerId: j.playerId, token: j.token });
  assert.equal((await again.next('error')).code, 'unknown_player');
  await Promise.all([host.close(), p.c.close(), again.close()]);
});

test('only the host can advance the quiz; host can reconnect with its token', async () => {
  const { host, code, hostToken } = await newQuiz();
  const p = await join(code, 'Sneaky');
  p.c.send({ type: 'next' });
  assert.equal((await p.c.next('error')).code, 'not_allowed');
  await host.close();

  const host2 = await client();
  host2.send({ type: 'host', code, hostToken });
  const st = (await host2.next('host_state')).state;
  assert.equal(st.playerCount, 1);
  host2.send({ type: 'next' });
  await p.c.next('question');
  host2.send({ type: 'end' });
  const ended = await p.c.next('ended');
  assert.equal(ended.totalPlayers, 1);
  await Promise.all([host2.close(), p.c.close()]);
});
