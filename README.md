# Live_Quiz_Game
A real-time quiz game built with Node.js and WebSockets. The host sends timed questions; players answer from their phones within 10 seconds, and fast correct answers score more. The server blocks late and double answers, a live leaderboard updates after each question, and players who drop out can rejoin with their score intact.
# Live Quiz Game

A real-time quiz show. A host creates a quiz and sends questions one at a time; players join from their phones, get 10 seconds per question, and a leaderboard updates after every question. Correct, fast answers score more. A player who drops out and comes back keeps their score and picks up where they left off.

- **Stack:** Node.js (≥ 18) + [`ws`](https://github.com/websockets/ws) on the server, plain HTML/JS in the browser. One dependency, no build step.
- **Server-authoritative:** the server owns the clock, the timing rules, scoring and the leaderboard. Clients only show what the server tells them and send what the player tapped.

---

## Run it

```bash
npm install
npm start            # http://localhost:3000
```

1. Open **http://localhost:3000/host**, edit the sample questions if you like, press **Create quiz**. You get a 6-character code.
2. On phones / other tabs open **http://localhost:3000/?code=CODE** (or type the code), enter a name, join.
3. Host presses **Start quiz**, then **Next question** after each reveal, and **End quiz** at the end.

Phones on the same Wi-Fi can use `http://<your-computer-ip>:3000`. `PORT` and `QUESTION_MS` env vars override the defaults.

```bash
npm test             # 18 tests: engine rules + end-to-end over real WebSockets
npm run load -- 3000 # 3000 bot players, 3 questions, 5% drop and reconnect mid-question
```

Sample load run on a laptop (single process):

```
3000 players joined in 1432 ms
Q1: delivered to all within 45 ms of each other
Q2: delivered to all within 38 ms of each other
Q3: delivered to all within 147 ms of each other
OK { players: 3000, acceptedAnswers: 8570, duplicateAcksAfterReconnect: 430, rejected: 0, reconnects: 430 }
```

Every one of the 9000 answers was counted exactly once, including the 430 where the bot's connection was killed right after it answered and it resent the answer after reconnecting.

---

## How the requirements are met

| Requirement | How |
|---|---|
| **Everyone gets the question at the same moment** | The server broadcasts the question with `startsAt = now + 1s` and `endsAt = startsAt + 10s` in server time. Each client measures its clock offset to the server on connect (NTP-style, best of 5 pings) and reveals the question when *server time* reaches `startsAt`. Network delay is absorbed by the 1 s lead, so a phone with 300 ms latency and one with 30 ms show it at the same instant. The message is serialized once and written to every socket. |
| **Nobody answers after time runs out** | The client locks its buttons at `endsAt`. The server, using its own clock, rejects answers received after `endsAt + 400 ms` (the grace is for packets already in flight, not extra thinking time: an answer in the grace period scores the minimum, and the correct answer is only revealed after the window closes). Answers before `startsAt`, for a previous question, or after close are also rejected. |
| **Nobody answers twice** | One answer per player per question, stored on the server. Resending the *same* answer is an idempotent success (so a phone can safely retry after a network blip); a *different* second answer is rejected. Counts and scores are only applied once, when the question closes. |
| **Fair scoring** | Correct: 1000 points at 0 s, falling linearly to 500 at 10 s, measured from the server's `startsAt` to when the server received the answer. Wrong or no answer: 0. Ties are broken by total time taken on correct answers, then by join order. The correct option is never sent to players before the reveal. |
| **Live leaderboard** | Rebuilt when each question closes and pushed to everyone: top 10 to all, plus a small personal message with each player's own score and rank. The host sees live answer counts while the question is open. |
| **Rejoin without losing score** | On join a player gets a `playerId` + secret `token`, stored in `localStorage`. On any reconnect (network drop, app backgrounded, page reload) the client sends `resume` and receives a full snapshot: phase, the open question and its deadline, whether they already answered, their score and rank, the last results. An answer tapped while offline is kept and sent on reconnect if the window is still open. A player can also **leave** on purpose (Leave quiz button): in the lobby their name is freed; after the start their score stays on the board but their session is revoked. If the same player connects from a second tab or device, the newer one takes over. The host can also reconnect with its own token. |
| **Patchy networks** | Client reconnects forever with capped exponential backoff + jitter (so 10,000 phones don't reconnect in lockstep), and retries immediately when the browser comes back online or the tab is foregrounded. The server pings every 10 s and drops dead sockets; a socket too far behind on writes is cut rather than slowing everyone else, and it resyncs from the snapshot when it reconnects. |

### Project layout

```
src/game.js     Game engine. Pure logic, no I/O, injectable clock. All the rules live here.
src/server.js   HTTP (static files, /healthz) + WebSocket transport, timers, broadcast, auth, rate limits.
public/net.js   Browser client: reconnect, clock sync.
public/index.html  Player app.     public/host.html  Host dashboard.
test/game.test.js  Engine rules with a fake clock (late, early, double, stale, ties, idempotent close, resume).
test/e2e.test.js   Real server + sockets: full game, rejections, drop and resume mid-question, device takeover, host auth.
scripts/load.js    Bot load test with random drops.
```

### Protocol (JSON over one WebSocket)

Client → server: `create`, `host` (host resume), `join`, `resume`, `answer {questionId, choice}`, `leave`, `next`, `end`, `ping`.
Server → client: `created`, `host_state`, `joined {playerId, token, state}`, `question`, `answer_ack {duplicate}`, `answer_rejected {code}`, `left`, `results`, `you`, `ended`, `players`, `progress` (host), `pong`, `error`.

### Scope and what's left out

State lives in memory in one process: a server restart loses the running quiz (players then see "session not found" and can rejoin by name). No accounts (name + per-session token), and the host token is the only admin credential. The design note below covers what changes for production scale.

---

## Design note: 100,000 players answering at the same moment

- **Split the fan-out from the game logic.** Players connect to a fleet of stateless WebSocket gateways (~20k–50k connections each, behind a load balancer; ~5 nodes for 100k with headroom). Each quiz has a single authoritative **game coordinator**. The coordinator publishes each question once to a pub/sub channel (Redis Pub/Sub or NATS); every gateway gets it and writes the same pre-serialized bytes to its local sockets. Broadcast is then O(gateways) for the coordinator and O(local sockets) per gateway, and a gateway never has to know about any other.

- **Make "the same moment" a scheduled time, not a delivery race.** The question goes out ~1–2 s ahead with a server-time `startsAt`/`endsAt`, and clients reveal and lock on a clock synced to the server (as in this build). For extra fairness the question can be pushed early *encrypted*, with a tiny key broadcast at `startsAt`, so nobody can read it early off the wire. Spread out the load spikes: clients reconnect with jittered backoff, and the question payload (and any images) can sit on a CDN, with only the key and timing going over the socket.

- **Answer ingestion: absorb 100k writes in ~10 s without a hot spot.** Gateways do the cheap checks (authenticated socket, correct question id, within `endsAt + grace` by the server clock) and stamp the receive time, then forward answers in batches to a partitioned stream (Kafka/Redpanda, or Redis Streams sharded by `playerId`). Exactly-one-answer is enforced at the store with an idempotent write keyed on `(quizId, questionId, playerId)`: Redis `HSETNX`, or a primary key / `INSERT … ON CONFLICT DO NOTHING`. Client retries are therefore always safe, and the coordinator never touches 100k individual answers on the hot path.

- **Scoring and leaderboard in bulk when the window closes.** When the window shuts, scorer workers (one per partition) read the answers, compute points from the server timestamps, and do `ZINCRBY` on a Redis sorted set for the quiz. Top 10 is `ZREVRANGE`, a player's rank is `ZREVRANK`, both O(log n). The coordinator broadcasts one shared results message (correct answer, distribution, top 10); each gateway adds the personal score/rank for its own sockets from a batched lookup. 100k players are scored and ranked in well under a second.

- **Reconnect is a read of durable state.** Player sessions (signed token → playerId), scores and answers live in Redis (replicated, with AOF) and are mirrored to Postgres for the record. Any gateway can serve a `resume`: verify the token, then build the snapshot from the current question state + the player's answer + their score/rank. Losing a gateway costs only reconnects. Losing the coordinator means a standby takes over the quiz (leader lease in Redis/etcd), because all its state and the question timeline are stored, not in memory.

- **Protect the show: prove it and watch it.** Rate-limit per connection and per player, cap message sizes, keep the correct answer off clients until reveal, and log every accepted/rejected answer with timestamps so disputes can be replayed. Before a 9 pm show, load-test with 100k+ simulated clients on bad networks (latency, packet loss, mass drop and reconnect). On the night, dashboard delivery spread, answer-ack latency, rejection reasons and reconnect rate, and scale the gateways up before 9 pm instead of relying on autoscaling during the spike.
