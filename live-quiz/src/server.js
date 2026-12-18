'use strict';
/**
 * HTTP + WebSocket server. Thin transport layer around the Quiz engine:
 * it authenticates sockets, routes messages, runs the question timers and
 * fans out broadcasts. All game rules live in game.js.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { Quiz, GameError, PHASE } = require('./game');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

const HEARTBEAT_MS = 10_000;
const MAX_BUFFERED = 1 << 20; // a socket this far behind gets cut; it will reconnect and resync
const RATE = { burst: 30, perSec: 15 };
const ROOM_TTL_MS = 60 * 60 * 1000; // ended rooms are kept an hour for late reconnects

function newCode(rooms) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I
  for (;;) {
    let c = '';
    for (const b of crypto.randomBytes(6)) c += alphabet[b % alphabet.length];
    if (!rooms.has(c)) return c;
  }
}

function serveStatic(req, res) {
  const url = new URL(req.url, 'http://x');
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/') rel = '/index.html';
  if (rel === '/host') rel = '/host.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403).end();
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found');
      return;
    }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(data);
  });
}

function createServer({ config = {}, now = Date.now, log = console.log } = {}) {
  const rooms = new Map(); // code -> room

  const server = http.createServer((req, res) => {
    if (req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, rooms: rooms.size, sockets: wss.clients.size }));
      return;
    }
    serveStatic(req, res);
  });
  const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });

  // ------------------------------------------------------------- helpers

  function send(ws, msg) {
    if (ws.readyState !== ws.OPEN) return;
    ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg));
  }

  /** Serialize once, write to every socket. A slow socket is cut, not waited on. */
  function broadcast(room, msg, { players = true, hosts = true } = {}) {
    const data = JSON.stringify(msg);
    const write = (ws) => {
      if (ws.bufferedAmount > MAX_BUFFERED) ws.terminate();
      else send(ws, data);
    };
    if (players) room.playerSockets.forEach(write);
    if (hosts) room.hosts.forEach(write);
  }

  function makeRoom(quiz) {
    return {
      quiz,
      hosts: new Set(),
      playerSockets: new Map(), // playerId -> ws (one live socket per player)
      timer: null,
      progressTimer: null,
      lobbyTimer: null,
      expireTimer: null,
    };
  }

  /** Host dashboard: answers coming in, connected players. Throttled. */
  function scheduleProgress(room) {
    if (room.progressTimer) return;
    room.progressTimer = setTimeout(() => {
      room.progressTimer = null;
      const q = room.quiz;
      const msg = {
        type: 'progress',
        playerCount: q.players.size,
        connected: room.playerSockets.size,
        answered: q.phase === PHASE.QUESTION ? q.current.answers.size : null,
        counts: q.phase === PHASE.QUESTION ? q.current.counts : null,
      };
      broadcast(room, msg, { players: false });
    }, 200);
  }

  /** Lobby player counter for players. Throttled. */
  function scheduleLobbyCount(room) {
    if (room.lobbyTimer) return;
    room.lobbyTimer = setTimeout(() => {
      room.lobbyTimer = null;
      broadcast(room, { type: 'players', playerCount: room.quiz.players.size }, { hosts: false });
    }, 500);
  }

  function closeQuestion(room) {
    clearTimeout(room.timer);
    room.timer = null;
    const results = room.quiz.closeQuestion();
    if (!results) return;
    broadcast(room, { type: 'results', results });
    // Personal result: small message per player, after the shared one.
    for (const [playerId, ws] of room.playerSockets) {
      send(ws, { type: 'you', you: room.quiz.playerView(room.quiz.players.get(playerId)) });
    }
    scheduleProgress(room);
  }

  function endQuiz(room) {
    clearTimeout(room.timer);
    const final = room.quiz.end();
    broadcast(room, { type: 'ended', ...final });
    for (const [playerId, ws] of room.playerSockets) {
      send(ws, { type: 'you', you: room.quiz.playerView(room.quiz.players.get(playerId)) });
    }
    room.expireTimer = setTimeout(() => {
      for (const ws of [...room.hosts, ...room.playerSockets.values()]) ws.close(1000, 'room expired');
      rooms.delete(room.quiz.code);
    }, ROOM_TTL_MS);
    room.expireTimer.unref?.();
  }

  function attachPlayer(ws, room, player) {
    const old = room.playerSockets.get(player.id);
    if (old && old !== ws) {
      old.session = null; // so its close handler doesn't mark the player offline
      send(old, { type: 'error', code: 'replaced', message: 'You joined from another tab or device' });
      old.close(4000, 'replaced');
    }
    ws.session = { role: 'player', room, playerId: player.id };
    room.playerSockets.set(player.id, ws);
    player.connected = true;
    send(ws, {
      type: 'joined',
      playerId: player.id,
      token: player.token,
      state: room.quiz.snapshot(player),
    });
    scheduleProgress(room);
  }

  function getRoom(code) {
    const room = rooms.get(String(code || '').trim().toUpperCase());
    if (!room) throw new GameError('no_room', 'No quiz with that code');
    return room;
  }

  function requireRole(ws, role) {
    if (!ws.session || ws.session.role !== role) throw new GameError('not_allowed', `Only a ${role} can do that`);
    return ws.session;
  }

  // -------------------------------------------------------------- handlers

  const handlers = {
    ping(ws, msg) {
      // Clock sync: client estimates offset = serverTime - (t0 + t1) / 2
      send(ws, { type: 'pong', t0: msg.t0, serverTime: now() });
    },

    create(ws, msg) {
      const code = newCode(rooms);
      const quiz = new Quiz({ code, title: msg.title, questions: msg.questions, now, config });
      const room = makeRoom(quiz);
      rooms.set(code, room);
      ws.session = { role: 'host', room };
      room.hosts.add(ws);
      log(`[room ${code}] created with ${quiz.questions.length} questions`);
      send(ws, { type: 'created', code, hostToken: quiz.hostToken, state: quiz.hostSnapshot() });
    },

    host(ws, msg) {
      const room = getRoom(msg.code);
      room.quiz.checkHost(msg.hostToken);
      ws.session = { role: 'host', room };
      room.hosts.add(ws);
      send(ws, { type: 'host_state', state: room.quiz.hostSnapshot() });
    },

    join(ws, msg) {
      const room = getRoom(msg.code);
      const player = room.quiz.join(msg.name);
      attachPlayer(ws, room, player);
      scheduleLobbyCount(room);
    },

    resume(ws, msg) {
      const room = getRoom(msg.code);
      const player = room.quiz.resume(msg.playerId, msg.token);
      attachPlayer(ws, room, player);
    },

    answer(ws, msg) {
      const { room, playerId } = requireRole(ws, 'player');
      try {
        const { duplicate, answer } = room.quiz.submitAnswer(playerId, msg.questionId, msg.choice);
        send(ws, { type: 'answer_ack', questionId: msg.questionId, choice: answer.choice, duplicate });
        if (!duplicate) scheduleProgress(room);
      } catch (e) {
        if (!(e instanceof GameError)) throw e;
        send(ws, { type: 'answer_rejected', questionId: msg.questionId, code: e.code, message: e.message });
      }
    },

    leave(ws) {
      const { room, playerId } = requireRole(ws, 'player');
      room.quiz.leave(playerId);
      room.playerSockets.delete(playerId);
      ws.session = null; // socket stays open so they can join another quiz
      send(ws, { type: 'left' });
      scheduleProgress(room);
      scheduleLobbyCount(room);
    },

    next(ws) {
      const { room } = requireRole(ws, 'host');
      const question = room.quiz.nextQuestion();
      broadcast(room, { type: 'question', question, serverTime: now() });
      room.timer = setTimeout(() => closeQuestion(room), Math.max(0, room.quiz.closesAt() - now()));
      scheduleProgress(room);
      log(`[room ${room.quiz.code}] question ${question.index + 1}/${question.total}`);
    },

    end(ws) {
      const { room } = requireRole(ws, 'host');
      endQuiz(room);
      log(`[room ${room.quiz.code}] ended`);
    },
  };

  // ------------------------------------------------------------ connection

  wss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.session = null;
    ws.bucket = { tokens: RATE.burst, at: Date.now() };
    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.on('message', (data) => {
      // token-bucket rate limit
      const b = ws.bucket;
      const t = Date.now();
      b.tokens = Math.min(RATE.burst, b.tokens + ((t - b.at) / 1000) * RATE.perSec);
      b.at = t;
      if (b.tokens < 1) return send(ws, { type: 'error', code: 'rate_limited', message: 'Slow down' });
      b.tokens -= 1;

      let msg;
      try {
        msg = JSON.parse(data);
      } catch {
        return send(ws, { type: 'error', code: 'bad_json' });
      }
      const handler = msg && Object.hasOwn(handlers, msg.type) ? handlers[msg.type] : null;
      if (!handler) return send(ws, { type: 'error', code: 'unknown_type', re: msg && msg.type });
      try {
        handler(ws, msg);
      } catch (e) {
        if (e instanceof GameError) send(ws, { type: 'error', code: e.code, message: e.message, re: msg.type });
        else {
          log('handler error', e);
          send(ws, { type: 'error', code: 'internal', re: msg.type });
        }
      }
    });

    ws.on('close', () => {
      const s = ws.session;
      if (!s) return;
      if (s.role === 'host') s.room.hosts.delete(ws);
      if (s.role === 'player' && s.room.playerSockets.get(s.playerId) === ws) {
        s.room.playerSockets.delete(s.playerId);
        const p = s.room.quiz.players.get(s.playerId);
        if (p) p.connected = false; // score and answers stay; they can resume
        scheduleProgress(s.room);
      }
    });
  });

  // Dead-connection detection: phones on bad networks often vanish without a FIN.
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, HEARTBEAT_MS);
  heartbeat.unref?.();

  function close() {
    clearInterval(heartbeat);
    for (const room of rooms.values()) {
      clearTimeout(room.timer);
      clearTimeout(room.progressTimer);
      clearTimeout(room.lobbyTimer);
      clearTimeout(room.expireTimer);
    }
    for (const ws of wss.clients) ws.terminate();
    return new Promise((resolve) => wss.close(() => server.close(() => resolve())));
  }

  return { server, wss, rooms, close };
}

module.exports = { createServer };

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const config = {};
  if (process.env.QUESTION_MS) config.questionMs = Number(process.env.QUESTION_MS);
  const { server } = createServer({ config });
  server.listen(port, () => {
    console.log(`Live Quiz running on http://localhost:${port}`);
    console.log(`  host:   http://localhost:${port}/host`);
    console.log(`  player: http://localhost:${port}/`);
  });
}
