// ==UserScript==
// @name         Skidtajming – fördröjd FIS-livetiming
// @namespace    https://github.com/fjellandermedia/skidtajming
// @version      0.1.0
// @description  Fördröjer FIS liveresultat så att de inte ligger före tv-bilden.
// @match        https://live.fis-ski.com/*
// @match        http://live.fis-ski.com/*
// @run-at       document-start
// @grant        none
// ==/UserScript==
//
// Skidtajming körs i sidans egen JavaScript-miljö innan FIS-appen startar.
// Den fångar sidans datahämtningar och lämnar ut dem först när den valda
// fördröjningen har passerat. Två protokoll stöds:
//
//  1. "Inkrementellt" (alpint, snowboard, freestyle m.fl. – lv-xx1234.htm):
//     appen hämtar <codex>/main.xml och därefter <codex>/updtN.xml, där svaret
//     innehåller alla ändringar sedan N. Skidtajming följer själv servern i
//     realtid, sparar varje ändring med tidsstämpel och svarar appen med
//     ändringarna först när de är tillräckligt gamla.
//
//  2. "Ögonblicksbilder" (längd, backhoppning, nordisk kombination –
//     xx-1234/results-pda.htm): appen hämtar hela filer under /mobile/xx-1234/
//     om och om igen. Skidtajming sparar en historik per fil och svarar med den
//     senaste versionen som är minst så gammal som fördröjningen.

(() => {
  'use strict';
  if (window.__skidtajming) return;

  // ---------------------------------------------------------------- inställningar
  const STORAGE_KEY = 'skidtajming:delay';
  const COLLAPSED_KEY = 'skidtajming:collapsed';
  const DEFAULT_DELAY = 30; // sekunder
  const MAX_DELAY = 600;
  const MAIN_GRACE_MS = 15000; // vänta hellre lite på en nyare main.xml än att ta en gammal
  const SYNC_MARGIN = 2; // s, kompenserar för att vi upptäcker ändringar något sent
  const HISTORY_KEEP_MS = (MAX_DELAY + 120) * 1000;
  const NO_DATA_OVERLAY_TIMEOUT_MS = 12000;
  const SNAPSHOT_POLL_MS = 2000;

  const RE_INCREMENTAL = /^(https?:\/\/[^?#]*?\/)([a-z]{2,5}\d{2,6})\/(main|updt(\d+))\.xml(?:[?#].*)?$/i;
  const RE_SNAPSHOT = /\/mobile\/[a-z]{2,5}-\d{2,6}\/[^?#]+/i;

  const origFetch = window.fetch.bind(window);
  const OrigXHR = window.XMLHttpRequest;
  const now = () => Date.now();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function readStorage(key) {
    try { return window.localStorage.getItem(key); } catch (e) { return null; }
  }
  function writeStorage(key, value) {
    try { window.localStorage.setItem(key, value); } catch (e) { /* privat läge e.d. */ }
  }

  function clampDelay(v) {
    const n = Math.round(Number(v));
    if (!Number.isFinite(n)) return DEFAULT_DELAY;
    return Math.max(0, Math.min(MAX_DELAY, n));
  }

  const stored = readStorage(STORAGE_KEY);
  let delaySec = stored === null ? DEFAULT_DELAY : clampDelay(stored);
  const delayMs = () => delaySec * 1000;

  function setDelay(v) {
    delaySec = clampDelay(v);
    writeStorage(STORAGE_KEY, String(delaySec));
    scheduleRender();
  }

  // ---------------------------------------------------------------- gemensam status
  const state = {
    pageLoadedAt: now(),
    firstDataAt: null, // när den första riktiga datan hämtades
    lastSync: null, // {delay, kind, ageSec}
    overlayDismissed: false,
  };

  function markData(t) {
    if (state.firstDataAt === null || t < state.firstDataAt) state.firstDataAt = t;
  }

  // Tidpunkter (realtid) då något hände i loppet – används av synkknappen.
  const timeEvents = []; // {t, kind: 'finish' | 'inter'}
  function recordTimeEvent(t, kind) {
    timeEvents.push({ t, kind });
    const cutoff = now() - HISTORY_KEEP_MS;
    while (timeEvents.length && timeEvents[0].t < cutoff) timeEvents.shift();
  }

  function syncNow() {
    const P = now();
    const candidates = timeEvents.filter((e) => e.t <= P && e.t >= P - MAX_DELAY * 1000);
    if (!candidates.length) {
      state.lastSync = { ok: false };
      scheduleRender();
      return state.lastSync;
    }
    const finishes = candidates.filter((e) => e.kind === 'finish');
    const pick = (finishes.length ? finishes : candidates)[(finishes.length ? finishes : candidates).length - 1];
    const ageSec = Math.round((P - pick.t) / 1000);
    setDelay(ageSec + SYNC_MARGIN);
    state.lastSync = { ok: true, delay: delaySec, kind: pick.kind, ageSec };
    scheduleRender();
    return state.lastSync;
  }

  // ---------------------------------------------------------------- protokoll 1: inkrementellt
  function parseLive(body) {
    // <lt>...s:4:"live";a:2:{i:0;i:<refresh>;i:1;i:<count>;...
    const m = /s:4:"live";a:\d+:\{i:0;(?:i:(-?\d+)|d:([\d.]+)|N|s:\d+:"[^"]*");i:1;i:(\d+);/.exec(body);
    if (!m) return null;
    const refresh = Number(m[1] !== undefined ? m[1] : m[2]);
    return { refresh: refresh > 0 ? refresh : 1, count: Number(m[3]) };
  }

  function eventKinds(body) {
    const idx = body.indexOf('s:6:"events";');
    const kinds = { finish: false, inter: false, reloadmain: false };
    if (idx < 0) return kinds;
    const re = /i:0;s:\d+:"([a-z_]+)"/g;
    re.lastIndex = idx;
    let m;
    while ((m = re.exec(body))) {
      const k = m[1];
      if (/^(real)?finish(run)?$/.test(k)) kinds.finish = true;
      else if (/^(real)?(inter|sector)(run)?$/.test(k)) kinds.inter = true;
      else if (k === 'reloadmain') kinds.reloadmain = true;
    }
    return kinds;
  }

  const noChange = (n) => `<lt>a:1:{s:4:"live";a:2:{i:0;i:1;i:1;i:${n};}}</lt>`;
  const reloadMain = (n) =>
    `<lt>a:2:{s:4:"live";a:2:{i:0;i:1;i:1;i:${n};}s:6:"events";a:1:{i:0;a:1:{i:0;s:10:"reloadmain";}}}</lt>`;

  class Follower {
    constructor(codex) {
      this.codex = codex;
      this.base = null;
      this.snapshots = []; // {t, body, count}
      this.log = new Map(); // from -> {t, body, to}
      this.pos = null;
      this.refresh = 1;
      this.starting = null;
      this.running = false;
      this.lastServedSnapshot = null;
      this.served = []; // för felsökning/test: {from, to, t, servedAt}
    }

    url(file) {
      return `${this.base}${this.codex}/${file}?t=${now()}`;
    }

    async fetchText(file) {
      const r = await origFetch(this.url(file), { method: 'GET', cache: 'no-store' });
      if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
      return r.text();
    }

    async takeSnapshot() {
      const body = await this.fetchText('main.xml');
      const live = parseLive(body);
      if (!live) throw new Error('main.xml utan live-räknare');
      const snap = { t: now(), body, count: live.count };
      markData(snap.t);
      this.snapshots.push(snap);
      this.pos = live.count;
      this.refresh = live.refresh;
      this.prune();
      scheduleRender();
      return snap;
    }

    ensureStarted() {
      if (!this.starting) {
        this.starting = this.takeSnapshot().then((snap) => {
          this.loop();
          return snap;
        });
        this.starting.catch(() => { this.starting = null; });
      }
      return this.starting;
    }

    prune() {
      const cutoff = now() - HISTORY_KEEP_MS;
      // behåll alltid den senaste ögonblicksbilden som är äldre än gränsen
      while (this.snapshots.length > 1 && this.snapshots[1].t < cutoff) this.snapshots.shift();
      for (const [k, e] of this.log) if (e.t < cutoff) this.log.delete(k);
      if (this.served.length > 500) this.served.splice(0, this.served.length - 500);
    }

    async loop() {
      if (this.running) return;
      this.running = true;
      let errors = 0;
      for (;;) {
        await sleep(Math.max(1, this.refresh) * 1000);
        const from = this.pos;
        try {
          const body = await this.fetchText(`updt${from}.xml`);
          const live = parseLive(body);
          errors = 0;
          if (!live) continue;
          this.refresh = live.refresh;
          if (live.count === from) continue;
          const t = now();
          const kinds = eventKinds(body);
          this.log.set(from, { t, body, to: live.count });
          if (kinds.finish) recordTimeEvent(t, 'finish');
          else if (kinds.inter) recordTimeEvent(t, 'inter');
          if (kinds.reloadmain) await this.takeSnapshot();
          else this.pos = live.count;
          this.prune();
          scheduleRender();
        } catch (e) {
          errors += 1;
          if (errors >= 5) {
            errors = 0;
            try { await this.takeSnapshot(); } catch (e2) { /* försök igen senare */ }
          }
        }
      }
    }

    pickSnapshot() {
      const limit = now() - delayMs() + MAIN_GRACE_MS;
      let chosen = null;
      for (const s of this.snapshots) if (s.t <= limit) chosen = s;
      return chosen || this.snapshots[0];
    }

    async serveMain() {
      for (;;) {
        const snap = this.pickSnapshot();
        const wait = snap.t + delayMs() - now();
        if (wait <= 0) {
          this.lastServedSnapshot = snap;
          return snap.body;
        }
        await sleep(Math.min(wait, 500));
      }
    }

    serveUpdate(n) {
      const e = this.log.get(n);
      if (e) {
        if (e.t + delayMs() <= now()) {
          if (!e.servedAt) {
            e.servedAt = now();
            this.served.push({ from: n, to: e.to, t: e.t, servedAt: e.servedAt });
          }
          return e.body;
        }
        return noChange(n);
      }
      if (n === this.pos || this.snapshots.some((s) => s.count === n)) return noChange(n);
      // Okänd position (t.ex. efter avbrott): be appen läsa om main.xml när det
      // finns en nyare ögonblicksbild som hunnit bli gammal nog.
      const last = this.lastServedSnapshot;
      const newer = this.snapshots.find((s) => (!last || s.t > last.t) && s.t + delayMs() <= now());
      return newer ? reloadMain(n) : noChange(n);
    }

    pendingCount() {
      const limit = now() - delayMs();
      let n = 0;
      for (const e of this.log.values()) if (e.t > limit) n += 1;
      return n;
    }
  }

  const followers = new Map();
  function getFollower(codex, base) {
    let f = followers.get(codex);
    if (!f) {
      f = new Follower(codex);
      followers.set(codex, f);
    }
    if (!f.base) f.base = base;
    return f;
  }

  function xmlResponse(text) {
    return new Response(text, { status: 200, statusText: 'OK', headers: { 'Content-Type': 'text/xml; charset=utf-8' } });
  }

  async function handleIncremental(m, input, init) {
    const base = m[1];
    const codex = m[2].toLowerCase();
    const f = getFollower(codex, base);
    if (m[3].toLowerCase() === 'main') {
      try {
        await f.ensureStarted();
      } catch (e) {
        return origFetch(input, init);
      }
      return xmlResponse(await f.serveMain());
    }
    const n = Number(m[4]);
    if (f.pos === null) {
      f.ensureStarted().catch(() => {});
      return xmlResponse(noChange(n));
    }
    return xmlResponse(f.serveUpdate(n));
  }

  // ---------------------------------------------------------------- protokoll 2: ögonblicksbilder
  const snapStores = new Map(); // nyckel -> {entries: [{t,status,statusText,body,ctype}], inflight}

  function snapshotKey(abs) {
    const u = new URL(abs);
    u.searchParams.delete('t');
    u.searchParams.delete('_');
    return u.pathname + u.search; // värden ignoreras – appen kan byta server
  }

  function recordSnapshot(key, entry) {
    let st = snapStores.get(key);
    const prev = st.entries[st.entries.length - 1];
    st.entries.push(entry);
    if (!entry.error) markData(entry.t);
    if (prev && entry.status === 200 && prev.body !== entry.body && /results/i.test(key)) {
      recordTimeEvent(entry.t, /-99\.json/i.test(key) ? 'finish' : 'inter');
    }
    const cutoff = now() - HISTORY_KEEP_MS;
    while (st.entries.length > 1 && st.entries[1].t < cutoff) st.entries.shift();
    scheduleRender();
  }

  function withFreshTimestamp(abs) {
    const u = new URL(abs);
    u.searchParams.set('t', String(now()));
    return u.href;
  }

  function realFetchSnapshot(abs, key) {
    const st = snapStores.get(key);
    if (st.inflight) return st.inflight;
    st.inflight = origFetch(withFreshTimestamp(abs), { method: 'GET', cache: 'no-store' })
      .then(async (r) => ({
        t: now(),
        status: r.status,
        statusText: r.statusText,
        body: await r.text(),
        ctype: r.headers.get('content-type') || '',
      }))
      .catch(() => ({ t: now(), status: 0, statusText: '', body: '', ctype: '', error: true }))
      .then((entry) => {
        st.inflight = null;
        recordSnapshot(key, entry);
        return entry;
      });
    return st.inflight;
  }

  // Appen hämtar vissa filer sällan (t.ex. bara när live.xml säger att något
  // ändrats). För att ha en tät historik i realtid bevakar vi därför själva
  // alla filer som appen har frågat efter den senaste tiden.
  let snapshotPoller = null;
  function startSnapshotPoller() {
    if (snapshotPoller) return;
    snapshotPoller = setInterval(() => {
      const keepAlive = Math.max(120000, delayMs() + 60000);
      for (const [key, st] of snapStores) {
        if (now() - st.lastRequested > keepAlive) continue;
        const last = st.entries[st.entries.length - 1];
        if (!last || now() - last.t >= SNAPSHOT_POLL_MS - 200) realFetchSnapshot(st.lastUrl, key);
      }
    }, SNAPSHOT_POLL_MS);
  }

  const notYet = () => ({ t: now(), status: 404, statusText: 'Not Found', body: '', ctype: 'text/plain' });

  function inWarmup() {
    return state.firstDataAt === null || now() < state.firstDataAt + delayMs();
  }

  async function snapshotFetch(abs) {
    const key = snapshotKey(abs);
    if (!snapStores.has(key)) snapStores.set(key, { entries: [], inflight: null, lastRequested: 0, lastUrl: abs });
    const st = snapStores.get(key);
    st.lastRequested = now();
    st.lastUrl = abs;
    startSnapshotPoller();
    if (!st.entries.length) await realFetchSnapshot(abs, key);
    const limit = now() - delayMs();
    let due = null;
    for (const e of st.entries) if (e.t <= limit) due = e;
    if (due) return due;
    // Inget är gammalt nog. Under uppstarten visar vi det äldsta vi har –
    // sidan är då täckt av överlägget. Efter uppstarten är det en fil som
    // appen inte frågat efter tidigare (t.ex. en ny flik): svara "finns inte
    // än" tills dess historik hunnit bli lika gammal som fördröjningen.
    return inWarmup() ? st.entries[0] : notYet();
  }

  function entryToResponse(entry) {
    if (entry.error) return Promise.reject(new TypeError('Failed to fetch'));
    const headers = entry.ctype ? { 'Content-Type': entry.ctype } : {};
    return new Response(entry.body, { status: entry.status, statusText: entry.statusText, headers });
  }

  // ---------------------------------------------------------------- fetch
  function requestUrl(input) {
    if (typeof input === 'string') return input;
    if (input instanceof URL) return input.href;
    return input && input.url;
  }

  window.fetch = function skidtajmingFetch(input, init) {
    try {
      const url = requestUrl(input);
      const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
      if (url && method === 'GET') {
        const abs = new URL(url, location.href).href;
        const m = RE_INCREMENTAL.exec(abs);
        if (m) return handleIncremental(m, input, init);
        if (RE_SNAPSHOT.test(abs)) return snapshotFetch(abs).then(entryToResponse);
      }
    } catch (e) {
      console.warn('[skidtajming]', e);
    }
    return origFetch(input, init);
  };

  // ---------------------------------------------------------------- XMLHttpRequest
  class SkidtajmingXHR extends OrigXHR {
    open(method, url, async, user, password) {
      this.__ts = null;
      try {
        const abs = new URL(String(url), location.href).href;
        if (String(method).toUpperCase() === 'GET' && async !== false && RE_SNAPSHOT.test(abs)) {
          this.__ts = { abs, readyState: 1, status: 0, statusText: '', body: '', ctype: '', aborted: false };
        }
      } catch (e) { /* ogiltig url – låt originalet hantera */ }
      if (arguments.length <= 2) return super.open(method, url);
      return super.open(method, url, async, user, password);
    }

    send(body) {
      const ts = this.__ts;
      if (!ts) return super.send(body);
      this.__fire('loadstart');
      snapshotFetch(ts.abs).then((entry) => {
        if (ts.aborted) return;
        if (entry.error) {
          ts.readyState = 4;
          this.__fire('readystatechange');
          this.__fire('error');
          this.__fire('loadend');
          return;
        }
        ts.status = entry.status;
        ts.statusText = entry.statusText || (entry.status === 200 ? 'OK' : '');
        ts.body = entry.body;
        ts.ctype = entry.ctype;
        for (const rs of [2, 3, 4]) {
          ts.readyState = rs;
          this.__fire('readystatechange');
        }
        this.__fire('load');
        this.__fire('loadend');
      });
      return undefined;
    }

    abort() {
      const ts = this.__ts;
      if (!ts) return super.abort();
      if (ts.aborted || ts.readyState === 4) return undefined;
      ts.aborted = true;
      ts.status = 0;
      ts.readyState = 4;
      this.__fire('readystatechange');
      this.__fire('abort');
      this.__fire('loadend');
      ts.readyState = 0;
      return undefined;
    }

    __fire(type) {
      try {
        this.dispatchEvent(new ProgressEvent(type));
      } catch (e) {
        console.error('[skidtajming]', e);
      }
    }

    get readyState() { return this.__ts ? this.__ts.readyState : super.readyState; }
    get status() { return this.__ts ? this.__ts.status : super.status; }
    get statusText() { return this.__ts ? this.__ts.statusText : super.statusText; }
    get responseText() { return this.__ts ? this.__ts.body : super.responseText; }
    get responseURL() { return this.__ts ? this.__ts.abs : super.responseURL; }
    get response() {
      if (!this.__ts) return super.response;
      if (this.responseType === 'json') {
        try { return JSON.parse(this.__ts.body); } catch (e) { return null; }
      }
      return this.__ts.body;
    }
    getAllResponseHeaders() {
      if (!this.__ts) return super.getAllResponseHeaders();
      return this.__ts.ctype ? `content-type: ${this.__ts.ctype}\r\n` : '';
    }
    getResponseHeader(name) {
      if (!this.__ts) return super.getResponseHeader(name);
      return String(name).toLowerCase() === 'content-type' && this.__ts.ctype ? this.__ts.ctype : null;
    }
  }
  window.XMLHttpRequest = SkidtajmingXHR;

  // ---------------------------------------------------------------- gränssnitt
  function pendingCount() {
    let n = 0;
    for (const f of followers.values()) n += f.pendingCount();
    const limit = now() - delayMs();
    for (const st of snapStores.values()) {
      let changes = 0;
      for (let i = 1; i < st.entries.length; i += 1) {
        const e = st.entries[i];
        if (e.t > limit && e.body !== st.entries[i - 1].body) changes += 1;
      }
      n += changes;
    }
    return n;
  }

  function overlayInfo() {
    if (state.overlayDismissed || delaySec === 0) return null;
    if (state.firstDataAt === null) {
      // Ingen data ännu. Täck sidan en kort stund (t.ex. längdsidan som
      // levereras med resultat i html), men inte för evigt på sidor utan livedata.
      if (now() - state.pageLoadedAt < NO_DATA_OVERLAY_TIMEOUT_MS) return { waiting: true, left: null };
      return null;
    }
    const left = Math.ceil((state.firstDataAt + delayMs() - now()) / 1000);
    return left > 0 ? { waiting: false, left } : null;
  }

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    .overlay {
      position: fixed; inset: 0; z-index: 2147483646;
      background: #0c121c; color: #fff;
      display: flex; flex-direction: column; align-items: center; justify-content: center;
      gap: 12px; text-align: center; padding: 24px;
    }
    .overlay[hidden] { display: none; }
    .overlay h2 { margin: 0; font-size: 22px; font-weight: 600; }
    .overlay .big { font-size: 56px; font-weight: 700; font-variant-numeric: tabular-nums; }
    .overlay p { margin: 0; max-width: 420px; color: #c9d3e0; font-size: 15px; line-height: 1.4; }
    .overlay button.link { background: none; border: 0; color: #9cc3ff; text-decoration: underline; cursor: pointer; font-size: 14px; }
    .panel {
      position: fixed; right: 12px; bottom: 12px; z-index: 2147483647;
      background: #10203a; color: #fff; border-radius: 12px;
      box-shadow: 0 6px 24px rgba(0,0,0,.35); font-size: 14px;
    }
    .pill { display: flex; align-items: center; gap: 8px; padding: 8px 12px; cursor: pointer; user-select: none; border: 0; background: none; color: inherit; font-size: 14px; }
    .dot { width: 9px; height: 9px; border-radius: 50%; background: #3ecf6e; flex: none; }
    .dot.wait { background: #f0b429; }
    .body { padding: 4px 14px 14px; width: 280px; }
    .body[hidden] { display: none; }
    .row { display: flex; align-items: center; gap: 6px; margin: 8px 0; }
    .row button, .sync {
      background: #24395c; color: #fff; border: 0; border-radius: 8px;
      padding: 8px 0; font-size: 14px; cursor: pointer; flex: 1;
    }
    .row button:hover, .sync:hover { background: #2f4a76; }
    .row input {
      width: 76px; flex: none; text-align: center; font-size: 20px; font-weight: 700;
      padding: 4px; border-radius: 8px; border: 1px solid #39537d; background: #0b1729; color: #fff;
      font-variant-numeric: tabular-nums;
    }
    .sync { width: 100%; padding: 10px; background: #1f6feb; font-weight: 600; }
    .sync:hover { background: #3b82f6; }
    .status { margin-top: 8px; color: #b8c4d6; font-size: 12.5px; line-height: 1.4; min-height: 1.4em; }
    .title { display: flex; justify-content: space-between; align-items: center; font-weight: 600; }
    .title button { background: none; border: 0; color: #b8c4d6; cursor: pointer; font-size: 18px; }
  `;

  let ui = null;

  function buildUi() {
    const host = document.createElement('skidtajming-ui');
    const root = host.attachShadow({ mode: 'closed' });
    const h = (tag, attrs = {}, ...children) => {
      const node = document.createElement(tag);
      for (const [k, v] of Object.entries(attrs)) {
        if (k === 'hidden') node.hidden = v;
        else node.setAttribute(k, v);
      }
      for (const c of children) node.append(c);
      return node;
    };
    const style = document.createElement('style');
    style.textContent = CSS;
    const button = (attrs, text) => h('button', attrs, text);
    root.append(
      style,
      h('div', { class: 'overlay', hidden: true },
        h('h2', {}, 'Fördröjer liveresultaten'),
        h('div', { class: 'big' }),
        h('p', { class: 'msg' }),
        button({ class: 'link', 'data-act': 'dismiss' }, 'Visa ändå')),
      h('div', { class: 'panel' },
        h('button', { class: 'pill', 'data-act': 'toggle', title: 'Skidtajming – fördröjning' },
          h('span', { class: 'dot' }),
          h('span', {}, '⏱ ', h('b', { class: 'pillDelay' }))),
        h('div', { class: 'body', hidden: true },
          h('div', { class: 'title' },
            h('span', {}, 'Fördröjning'),
            button({ 'data-act': 'toggle', title: 'Minimera' }, '–')),
          h('div', { class: 'row' },
            button({ 'data-step': '-5' }, '−5'),
            button({ 'data-step': '-1' }, '−1'),
            h('input', { type: 'number', min: '0', max: String(MAX_DELAY), step: '1', 'aria-label': 'Fördröjning i sekunder' }),
            button({ 'data-step': '1' }, '+1'),
            button({ 'data-step': '5' }, '+5')),
          button({ class: 'sync', 'data-act': 'sync' }, '🏁 Synka – tryck vid målgång i tv'),
          h('div', { class: 'status' }))));
    const el = (sel) => root.querySelector(sel);
    ui = {
      host,
      overlay: el('.overlay'),
      overlayBig: el('.overlay .big'),
      overlayMsg: el('.overlay .msg'),
      pillDelay: el('.pillDelay'),
      dot: el('.dot'),
      body: el('.body'),
      input: el('input'),
      status: el('.status'),
    };
    ui.body.hidden = readStorage(COLLAPSED_KEY) !== '0';

    root.addEventListener('click', (ev) => {
      const t = ev.target.closest('button');
      if (!t) return;
      if (t.dataset.step) setDelay(delaySec + Number(t.dataset.step));
      const act = t.dataset.act;
      if (act === 'toggle') {
        ui.body.hidden = !ui.body.hidden;
        writeStorage(COLLAPSED_KEY, ui.body.hidden ? '1' : '0');
      } else if (act === 'sync') {
        syncNow();
      } else if (act === 'dismiss') {
        state.overlayDismissed = true;
      }
      render();
    });
    ui.input.addEventListener('change', () => setDelay(ui.input.value));
    ui.input.addEventListener('keydown', (ev) => ev.stopPropagation());

    (document.body || document.documentElement).appendChild(host);
    render();
    setInterval(render, 500);
  }

  function render() {
    if (!ui) return;
    if (!ui.host.isConnected) (document.body || document.documentElement).appendChild(ui.host);
    ui.pillDelay.textContent = `${delaySec} s`;
    if (document.activeElement !== ui.host) ui.input.value = String(delaySec);

    const ov = overlayInfo();
    ui.overlay.hidden = !ov;
    ui.dot.classList.toggle('wait', !!ov);
    if (ov) {
      ui.overlayBig.textContent = ov.left === null ? '…' : `${ov.left} s`;
      ui.overlayMsg.textContent = ov.left === null
        ? 'Hämtar data. Resultaten visas när de är minst lika gamla som din fördröjning.'
        : `Resultaten visas med ${delaySec} sekunders fördröjning. Sidan släpps fram när den första datan är tillräckligt gammal.`;
    }

    const lines = [];
    const pending = pendingCount();
    if (state.firstDataAt === null) lines.push('Väntar på livedata…');
    else lines.push(pending === 1 ? '1 uppdatering väntar.' : `${pending} uppdateringar väntar.`);
    const s = state.lastSync;
    if (s && s.ok) {
      const what = s.kind === 'finish' ? 'målgång' : 'mellantid';
      lines.push(`Synkad: senaste ${what} kom för ${s.ageSec} s sedan → ${s.delay} s.`);
    } else if (s && !s.ok) {
      lines.push('Ingen målgång eller mellantid registrerad ännu – prova igen efter nästa åkare.');
    }
    ui.status.textContent = lines.join(' ');
  }

  let renderQueued = false;
  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    setTimeout(() => { renderQueued = false; render(); }, 0);
  }

  function mountWhenPossible() {
    if (document.documentElement) {
      buildUi();
      return;
    }
    const mo = new MutationObserver(() => {
      if (document.documentElement) {
        mo.disconnect();
        buildUi();
      }
    });
    mo.observe(document, { childList: true });
  }
  mountWhenPossible();

  // ---------------------------------------------------------------- felsökning
  window.__skidtajming = {
    get delay() { return delaySec; },
    setDelay,
    sync: syncNow,
    stats() {
      return {
        delay: delaySec,
        firstDataAt: state.firstDataAt,
        pending: pendingCount(),
        followers: [...followers.values()].map((f) => ({
          codex: f.codex,
          pos: f.pos,
          snapshots: f.snapshots.map((s) => ({ t: s.t, count: s.count })),
          logSize: f.log.size,
          served: f.served.slice(),
        })),
        snapshotFiles: [...snapStores.entries()].map(([k, st]) => ({ key: k, entries: st.entries.length })),
        timeEvents: timeEvents.slice(),
      };
    },
  };
})();
