/**
 * Resilient WebSocket client shared by the host and player pages.
 *  - reconnects forever with capped exponential backoff + jitter
 *  - re-authenticates on every (re)connect through the onOpen callback
 *  - keeps a server clock offset so all clients reveal and lock questions
 *    at the same server instant, whatever their local clock says
 */
(function () {
  class Net {
    constructor({ onOpen, onMessage, onStatus }) {
      this.onOpen = onOpen;
      this.onMessage = onMessage;
      this.onStatus = onStatus || (() => {});
      this.offset = 0; // serverTime - localTime
      this.bestRtt = Infinity;
      this.attempt = 0;
      this.ws = null;
      this.connect();
      window.addEventListener('online', () => this.retryNow());
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden) this.retryNow();
      });
    }

    serverNow() {
      return Date.now() + this.offset;
    }

    connect() {
      clearTimeout(this.retryTimer);
      const url = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host;
      this.onStatus(this.attempt ? 'reconnecting' : 'connecting');
      const ws = new WebSocket(url);
      this.ws = ws;
      ws.onopen = () => {
        this.attempt = 0;
        this.onStatus('online');
        this.syncClock();
        this.onOpen && this.onOpen();
      };
      ws.onmessage = (ev) => {
        let msg;
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }
        if (msg.type === 'pong') return this.handlePong(msg);
        if (msg.type === 'question' && msg.serverTime && this.bestRtt === Infinity) {
          this.offset = msg.serverTime - Date.now();
        }
        this.onMessage(msg);
      };
      ws.onclose = (ev) => {
        if (this.ws !== ws) return;
        if (ev.code === 4000) {
          this.onStatus('replaced');
          return; // another tab took over this player; don't fight it
        }
        this.onStatus('reconnecting');
        this.scheduleRetry();
      };
      ws.onerror = () => {};
    }

    scheduleRetry() {
      const delay = Math.min(5000, 250 * 2 ** this.attempt) * (0.5 + Math.random());
      this.attempt += 1;
      this.retryTimer = setTimeout(() => this.connect(), delay);
    }

    retryNow() {
      if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return;
      this.attempt = 0;
      this.connect();
    }

    send(msg) {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify(msg));
        return true;
      }
      return false;
    }

    /** NTP-style: a few pings, keep the sample with the lowest round trip. */
    syncClock() {
      this.bestRtt = Infinity;
      let n = 0;
      const ping = () => {
        if (n++ >= 5) return;
        this.send({ type: 'ping', t0: Date.now() });
        setTimeout(ping, 150);
      };
      ping();
    }

    handlePong({ t0, serverTime }) {
      const t1 = Date.now();
      const rtt = t1 - t0;
      if (rtt < this.bestRtt) {
        this.bestRtt = rtt;
        this.offset = serverTime - (t0 + t1) / 2;
      }
    }
  }

  window.Net = Net;
  window.$ = (sel) => document.querySelector(sel);
  window.esc = (s) =>
    String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
})();
