'use strict';
/**
 * Load test: N bot players join one quiz and all answer every question.
 * Some bots drop and reconnect mid-question to exercise resume.
 *
 *   node scripts/load.js [players=2000] [url=ws://127.0.0.1:3000]
 *
 * Without a url it starts its own in-process server.
 */
const WebSocket = require('ws');
const { createServer } = require('../src/server');

const N = Number(process.argv[2]) || 2000;
const DROP_RATE = 0.05;
const sample = require('../public/sample-questions.json');
const questions = sample.questions.slice(0, 3);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function connect(url, onMsg) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.on('message', (d) => onMsg(JSON.parse(d), ws));
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

async function main() {
  let url = process.argv[3];
  let srv;
  if (!url) {
    srv = createServer({ config: { questionMs: 3000, leadMs: 500 }, log: () => {} });
    await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
    url = `ws://127.0.0.1:${srv.server.address().port}`;
  }

  const stats = { questionsRecv: 0, spreadMs: [], acks: 0, dup: 0, rejected: 0, resumed: 0, results: 0 };
  let code;
  let firstRecv = 0;
  let lastRecv = 0;

  const host = await connect(url, (m) => {
    if (m.type === 'created') code = m.code;
  });
  host.send(JSON.stringify({ type: 'create', title: 'Load', questions }));
  while (!code) await sleep(10);

  const bots = [];
  function wire(bot) {
    return (m, ws) => {
      if (m.type === 'joined') { bot.playerId = m.playerId; bot.token = m.token; }
      if (m.type === 'question') {
        const t = Date.now();
        firstRecv = firstRecv || t;
        lastRecv = Math.max(lastRecv, t);
        stats.questionsRecv++;
        const q = m.question;
        const delay = q.startsAt - Date.now() + Math.random() * 2000;
        setTimeout(async () => {
          const choice = Math.floor(Math.random() * q.options.length);
          ws.send(JSON.stringify({ type: "answer", questionId: q.id, choice }));
          if (Math.random() < DROP_RATE) {
            // drop right after answering, come back and resend (should be a duplicate ack)
            ws.terminate();
            await sleep(200 + Math.random() * 300);
            const ws2 = await connect(url, wire(bot));
            ws2.send(JSON.stringify({ type: 'resume', code, playerId: bot.playerId, token: bot.token }));
            bot.ws = ws2;
            stats.resumed++;
            ws2.send(JSON.stringify({ type: "answer", questionId: q.id, choice }));
          }
        }, Math.max(0, delay));
      }
      if (m.type === 'answer_ack') m.duplicate ? stats.dup++ : stats.acks++;
      if (m.type === 'answer_rejected') stats.rejected++;
      if (m.type === 'results') stats.results++;
    };
  }

  const t0 = Date.now();
  for (let i = 0; i < N; i += 200) {
    await Promise.all(
      Array.from({ length: Math.min(200, N - i) }, async (_, k) => {
        const bot = { name: `bot${i + k}` };
        bot.ws = await connect(url, wire(bot));
        bot.ws.send(JSON.stringify({ type: 'join', code, name: bot.name }));
        bots.push(bot);
      }),
    );
  }
  while (bots.some((b) => !b.playerId)) await sleep(20);
  console.log(`${N} players joined in ${Date.now() - t0} ms`);

  for (let qi = 0; qi < questions.length; qi++) {
    firstRecv = lastRecv = 0;
    const before = stats.results;
    host.send(JSON.stringify({ type: 'next' }));
    while (stats.results - before < N * 0.95) await sleep(50);
    await sleep(300);
    console.log(`Q${qi + 1}: delivered to all within ${lastRecv - firstRecv} ms of each other`);
  }

  // every bot gets exactly one confirmation per question: a fresh ack, or (after a drop) a duplicate ack for the answer the server already had
  console.log(stats.acks + stats.dup === N * questions.length && stats.rejected === 0 ? "OK" : "MISMATCH", {
    players: N,
    questions: questions.length,
    acceptedAnswers: stats.acks,
    duplicateAcksAfterReconnect: stats.dup,
    rejected: stats.rejected,
    reconnects: stats.resumed,
  });
  for (const b of bots) b.ws.terminate();
  host.terminate();
  if (srv) await srv.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
