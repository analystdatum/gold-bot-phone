"use strict";
// Gold Bot phone dashboard. Talks only to your Supabase project, signed in as YOU (the owner).
// It reads the journal copy and sends commands; your PC carries them out with the same risk checks as the PC dashboard.
(function () {
  const CFG = window.APP_CONFIG || {};
  const OFFLINE_SECONDS = CFG.offlineSeconds || 40;   // no heartbeat for this long = the PC is offline
  const POLL_SLOW = CFG.pollSlowMs || 3000;
  const POLL_FAST = CFG.pollFastMs || 1000;           // right after you send a command
  const TFS = ["M5", "M15", "H1", "H4"];
  const SESSION_KEY = "gb_session";

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s === null || s === undefined ? "" : s).replace(/[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const num = (v) => (v === null || v === undefined || v === "" || Number.isNaN(Number(v))) ? null : Number(v);
  const fmt = (v, d) => { const n = num(v); return n === null ? "\u2013" : n.toFixed(d === undefined ? 2 : d); };
  const when = (iso) => iso ? new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "\u2013";

  let session = null, timer = null, busy = false, fastUntil = 0, cloudOk = true;
  let symbol = null, tf = "M15", symbolsKey = "";
  let chart = null, candleSeries = null, ema20Series = null, ema50Series = null;
  let lastChartKey = "", lastChartAt = 0;
  let current = { st: {}, signals: [], trades: [], cmds: [] };
  let installEvent = null, seenPending = new Set();
  const awaiting = new Map();   // command id -> {label, sentAt}

  class HttpError extends Error {
    constructor(status, message) { super(message); this.status = status; }
  }

  // ---------------------------------------------------------------- sign-in and requests
  function loadSession() { try { return JSON.parse(localStorage.getItem(SESSION_KEY) || "null"); } catch (e) { return null; } }
  function saveSession(s) {
    session = s;
    try { if (s) localStorage.setItem(SESSION_KEY, JSON.stringify(s)); else localStorage.removeItem(SESSION_KEY); } catch (e) { /* private mode */ }
  }

  async function tokenRequest(grant, body) {
    const r = await fetch(`${CFG.url}/auth/v1/token?grant_type=${grant}`, {
      method: "POST", headers: { apikey: CFG.key, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (!r.ok) throw new HttpError(r.status, "sign-in refused");
    const d = await r.json();
    saveSession({ access_token: d.access_token, refresh_token: d.refresh_token,
                  expires_at: Date.now() / 1000 + (d.expires_in || 3600) });
  }

  let refreshing = null;   // one shared renewal, so several requests at once never use the same refresh token twice
  async function ensureToken() {
    if (!session) throw new HttpError(401, "not signed in");
    if (Date.now() / 1000 > session.expires_at - 60) {       // renew a minute before it runs out
      if (!refreshing) {
        refreshing = tokenRequest("refresh_token", { refresh_token: session.refresh_token })
          .finally(() => { refreshing = null; });
      }
      try { await refreshing; }
      catch (e) {
        if (e instanceof HttpError) signOut("Your session ended. Please sign in again.");
        throw e;
      }
    }
  }

  async function api(method, path, body, headers) {
    await ensureToken();
    const r = await fetch(CFG.url + path, {
      method,
      headers: Object.assign({ apikey: CFG.key, Authorization: "Bearer " + session.access_token,
                               "Content-Type": "application/json" }, headers || {}),
      body: body === undefined ? undefined : JSON.stringify(body) });
    if (r.status === 401) { signOut("Your session ended. Please sign in again."); throw new HttpError(401, "unauthorised"); }
    if (!r.ok) {
      let t = ""; try { t = await r.text(); } catch (e) { /* ignore */ }
      throw new HttpError(r.status, t.slice(0, 200));
    }
    if (r.status === 204) return null;
    const txt = await r.text();
    return txt ? JSON.parse(txt) : null;
  }

  async function myRole() {
    const rows = await api("GET", "/rest/v1/app_users?select=role");
    return rows && rows[0] ? rows[0].role : null;
  }

  $("loginForm").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const msg = $("loginMsg");
    msg.textContent = "Signing in\u2026";
    $("loginBtn").disabled = true;
    try {
      await tokenRequest("password", { email: $("email").value.trim(), password: $("password").value });
      const role = await myRole();
      if (role !== "owner") {
        saveSession(null);
        msg.textContent = role === "bot" ? "That is the BOT account. Sign in with your OWNER account."
                                         : "That account is not registered for this app.";
        return;
      }
      $("password").value = "";
      msg.textContent = "";
      startApp();
    } catch (e) {
      saveSession(null);
      msg.textContent = e instanceof HttpError ? "Sign-in failed: check your email and password."
                                              : "Cannot reach the server. Check your connection.";
    } finally { $("loginBtn").disabled = false; }
  });

  function showLogin(message) {
    stopPolling();
    $("app").hidden = true;
    $("login").hidden = false;
    if (message) $("loginMsg").textContent = message;
  }
  function signOut(message) { saveSession(null); showLogin(message); }
  $("signoutBtn").addEventListener("click", () => signOut(""));

  function startApp() {
    $("login").hidden = true;
    $("app").hidden = false;
    setupChart();
    loadAll();
  }

  // ---------------------------------------------------------------- polling
  function stopPolling() { clearTimeout(timer); timer = null; }
  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(async () => { await tick(); if (!$("app").hidden) schedule(); },
                       Date.now() < fastUntil ? POLL_FAST : POLL_SLOW);
  }
  async function loadAll() { await tick(); if (!$("app").hidden) schedule(); }

  async function tick() {
    if (busy) return;
    busy = true;
    try {
      const [stRows, signals, trades, cmds] = await Promise.all([
        api("GET", "/rest/v1/state?select=key,value,updated_at"),
        api("GET", "/rest/v1/signals?select=*&order=local_id.desc&limit=30"),
        api("GET", "/rest/v1/trades?select=*&order=local_id.desc&limit=30"),
        api("GET", "/rest/v1/commands?select=*&order=id.desc&limit=5")]);
      const st = {};
      (stRows || []).forEach((r) => { st[r.key] = r.value; });
      current = { st, signals: signals || [], trades: trades || [], cmds: cmds || [] };
      cloudOk = true;
      render();
      await maybeLoadChart();
    } catch (e) {
      if (!(e instanceof HttpError && e.status === 401)) { cloudOk = false; renderBanners(); }
    } finally { busy = false; }
  }
  document.addEventListener("visibilitychange", () => { if (!document.hidden && !$("app").hidden) tick(); });

  // ---------------------------------------------------------------- rendering
  const digitsFor = (sym) => { const p = (current.st.prices || {})[sym]; return p && Number.isInteger(p.digits) ? p.digits : 2; };
  const windowMin = () => ((current.st.limits || {}).window_minutes) || 5;
  const isAuto = () => !!(current.st.mode && current.st.mode.mode === "auto");
  const stopActive = () => !!(current.st.stop && current.st.stop.active);
  const heartbeatAge = () => { const hb = current.st.heartbeat; return hb && hb.at ? (Date.now() - Date.parse(hb.at)) / 1000 : null; };
  const pcOnline = () => { const a = heartbeatAge(); return a !== null && a <= OFFLINE_SECONDS; };
  const expiryMs = (s) => Date.parse(s.created_at) + windowMin() * 60000;
  const isLivePending = (s) => s.status === "PENDING" && s.created_at && expiryMs(s) > Date.now();
  const shownStatus = (s) => (s.status === "PENDING" && !isLivePending(s)) ? "EXPIRED" : s.status;

  function chip(id, text, cls) { const el = $(id); el.textContent = text; el.className = "chip" + (cls ? " " + cls : ""); }

  function renderBanners() {
    const out = [];
    if (!cloudOk) out.push(["amber", "No connection from this phone. Showing the last data received."]);
    const hb = current.st.heartbeat;
    if (!pcOnline()) {
      out.push(["amber", (hb && hb.at ? "Your PC is offline (last seen " + when(hb.at) + "). " : "Your PC has not reported yet. ") +
        "What you see may be old. A command you send is refused if the PC is still offline 2 minutes later, except the emergency stop."]);
    }
    if (stopActive()) out.push(["red", "EMERGENCY STOP IS ON: all new trades are blocked."]);
    if (isAuto()) {
      const execOk = current.st.executor && current.st.executor.running;
      out.push(["purple", "AUTO MODE IS ON: signals that pass the risk checks trade automatically (demo account)." +
        (execOk ? "" : " But the executor is not running, so nothing will trade.")]);
    }
    $("banners").innerHTML = out.map(([cls, t]) => `<div class="banner ${cls}">${esc(t)}</div>`).join("");
  }

  function render() {
    const st = current.st;
    const hb = st.heartbeat;
    chip("chipPc", pcOnline() ? "PC online" : (hb && hb.at ? "PC offline since " + when(hb.at) : "PC not seen"), pcOnline() ? "ok" : "bad");
    chip("chipMode", isAuto() ? "AUTO mode" : "Approve each trade", isAuto() ? "auto" : "");
    const execOk = !!(st.executor && st.executor.running);
    chip("chipExec", execOk ? "Executor running" : "Executor stopped", execOk ? "ok" : "warn");
    renderBanners();

    const a = st.account;
    $("account").textContent = a ? `Account ${a.login} (${a.demo ? "DEMO" : "NOT DEMO!"}) \u00b7 balance ${fmt(a.balance)} ${a.currency || ""}` +
      ` \u00b7 equity ${fmt(a.equity)} \u00b7 floating ${fmt(num(a.equity) - num(a.balance))}` : "No account data yet.";

    const stopBtn = $("stopBtn");
    stopBtn.textContent = stopActive() ? "RESUME trading" : "EMERGENCY STOP";
    stopBtn.className = "big " + (stopActive() ? "resume" : "stop");
    const modeBtn = $("modeBtn");
    modeBtn.textContent = isAuto() ? "Switch to approve-each-trade" : "Switch to AUTO mode";
    modeBtn.className = "big " + (isAuto() ? "resume" : "auto");

    renderPending();
    renderSignals();
    renderTrades();
    renderCommands();
    renderMarketControls();
  }

  function renderPending() {
    const live = current.signals.filter(isLivePending);
    $("pendingSec").hidden = live.length === 0;
    live.forEach((s) => { if (!seenPending.has(s.local_id)) { seenPending.add(s.local_id); if (navigator.vibrate) navigator.vibrate(200); } });
    document.title = live.length ? `(${live.length}) Gold Bot` : "Gold Bot";
    $("pending").innerHTML = live.map((s) => {
      const d = digitsFor(s.symbol);
      const trend = s.snapshot && s.snapshot.h1_trend ? s.snapshot.h1_trend : "\u2013";
      return `<div class="pend"><div class="hd"><span class="${esc(s.side)}">${esc(s.side)}</span> ${esc(s.symbol)} <span class="muted">${esc(s.strategy)}</span></div>
        <div class="grid"><div><b>Entry (approx.)</b>${fmt(s.entry, d)}</div><div><b>Stop loss</b>${fmt(s.sl, d)}</div>
        <div><b>Take profit</b>${fmt(s.tp, d)}</div><div><b>Lots</b>${fmt(s.lots, 2)}</div>
        <div><b>Money at risk</b>${fmt(s.risk_money)} (${fmt(s.risk_pct)}%)</div><div><b>Reward : risk</b>${fmt(s.reward_risk, 1)}</div></div>
        <div class="muted">H1 trend ${esc(trend)} \u00b7 expires in <span class="cd" data-expiry="${expiryMs(s)}">\u2026</span>.
        Approving re-prices at the live market and re-checks every risk rule.</div>
        <div class="btns"><button class="big go" data-act="approve" data-id="${Number(s.local_id)}">Approve</button>
        <button class="big no" data-act="reject" data-id="${Number(s.local_id)}">Reject</button></div></div>`;
    }).join("");
    tickCountdowns();
  }
  function tickCountdowns() {
    document.querySelectorAll(".cd").forEach((el) => {
      const left = Math.floor((Number(el.dataset.expiry) - Date.now()) / 1000);
      el.textContent = left > 0 ? `${Math.floor(left / 60)}m ${String(left % 60).padStart(2, "0")}s` : "expired";
    });
  }
  setInterval(tickCountdowns, 1000);

  $("pending").addEventListener("click", (ev) => {
    const b = ev.target.closest("button[data-act]");
    if (!b) return;
    b.disabled = true;                                   // one tap, one command
    sendCommand(b.dataset.act, Number(b.dataset.id), {}, `${b.dataset.act} signal #${b.dataset.id}`);
  });

  function renderSignals() {
    $("sigs").innerHTML = current.signals.length ? current.signals.map((s) => {
      const d = digitsFor(s.symbol), status = shownStatus(s);
      const reasons = (s.reasons || []).length ? `<div class="sub">${s.reasons.map(esc).join("<br>")}</div>` : "";
      return `<div class="item"><div class="top"><span><span class="${esc(s.side)}">${esc(s.side)}</span> ${esc(s.symbol)}</span>
        <span class="st st-${esc(String(status).replace(/[^A-Z]/g, ""))}">${esc(status)}</span></div>
        <div class="sub">${esc(when(s.created_at))} \u00b7 entry ${fmt(s.entry, d)} \u00b7 SL ${fmt(s.sl, d)} \u00b7 TP ${fmt(s.tp, d)} \u00b7 ${fmt(s.lots)} lots</div>${reasons}</div>`;
    }).join("") : `<div class="empty">No signals yet. One appears here whenever a strategy fires.</div>`;
  }

  function renderTrades() {
    $("trades").innerHTML = current.trades.length ? current.trades.map((t) => {
      const d = digitsFor(t.symbol);
      const open = t.status === "OPEN";
      const p = num(t.profit);
      const result = open ? "OPEN" : (p === null ? "closed" :
        `<span class="${p >= 0 ? "pos" : "neg"}">${fmt(p)}${t.r_multiple === null ? "" : " (" + fmt(t.r_multiple) + "R)"}</span>`);
      return `<div class="item"><div class="top"><span><span class="${esc(t.side)}">${esc(t.side)}</span> ${esc(t.symbol)} ${fmt(t.lots)} lots</span><span class="st">${result}</span></div>
        <div class="sub">${esc(when(t.opened_at))} \u00b7 fill ${fmt(t.fill_price, d)} \u00b7 SL ${fmt(t.sl, d)} \u00b7 TP ${fmt(t.tp, d)}${open ? "" : " \u00b7 " + esc(t.exit_reason || "")}</div></div>`;
    }).join("") : `<div class="empty">No trades yet.</div>`;
  }

  function renderCommands() {
    for (const c of current.cmds) {                      // finish the feedback for commands we sent
      const a = awaiting.get(c.id);
      if (a && c.status !== "pending") {
        awaiting.delete(c.id);
        setToast(`${a.label}: ${c.status === "done" ? "\u2714" : "\u2716"} ${c.result || c.status}`);
      }
    }
    for (const [id, a] of awaiting) {
      if (Date.now() - a.sentAt > 20000) setToast(`${a.label}: still waiting. Your PC may be offline or busy.`);
    }
    $("cmdlist").innerHTML = current.cmds.length ? "<b>Recent commands</b>" + current.cmds.map((c) =>
      `<div>#${Number(c.id)} ${esc(c.action)} \u2013 ${esc(c.status)}${c.result ? ": " + esc(c.result) : ""}</div>`).join("") : "";
  }
  function setToast(text) { $("toast").textContent = text; }

  // ---------------------------------------------------------------- commands
  async function sendCommand(action, signalId, payload, label) {
    const row = { action, payload: payload || {} };
    if (signalId !== undefined && signalId !== null) row.signal_local_id = signalId;
    label = label || action;
    setToast(`Sending \u201c${label}\u201d\u2026`);
    try {
      const res = await api("POST", "/rest/v1/commands", row, { Prefer: "return=representation" });
      awaiting.set(res[0].id, { label, sentAt: Date.now() });
      setToast(`Sent \u201c${label}\u201d. Waiting for your PC to confirm\u2026`);
      fastUntil = Date.now() + 25000;
      schedule();
    } catch (e) {
      let why = "there is no connection.";
      if (e instanceof HttpError) why = e.status >= 500 ? "the cloud service is unavailable right now." :
        (e.status === 401 || e.status === 403) ? "this account is not allowed to do that." : "the server refused it.";
      setToast("Could not send: " + why);
    }
  }
  $("stopBtn").addEventListener("click", () => {
    if (stopActive()) {
      if (confirm("Allow new trades again?")) sendCommand("resume", null, {}, "resume trading");
    } else sendCommand("stop", null, {}, "emergency stop");    // no confirmation: speed matters
  });
  $("modeBtn").addEventListener("click", () => {
    if (isAuto()) { sendCommand("set_mode", null, { mode: "semi" }, "switch to approve-each-trade"); return; }
    if (confirm("AUTO mode places trades without asking you. Your PC, the executor and the scanner must be running. Switch it on?"))
      sendCommand("set_mode", null, { mode: "auto" }, "switch to AUTO mode");
  });

  // ---------------------------------------------------------------- market and chart
  function renderMarketControls() {
    const markets = ((current.st.markets || {}).enabled || []).map((m) => m.symbol);
    const key = markets.join(",");
    if (key !== symbolsKey) {
      symbolsKey = key;
      $("symsel").innerHTML = markets.map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join("");
      if (!markets.includes(symbol)) symbol = markets[0] || null;
      if (symbol) $("symsel").value = symbol;
    }
    const p = symbol && (current.st.prices || {})[symbol];
    $("price").textContent = p ? `${fmt(p.bid, p.digits)} / ${fmt(p.ask, p.digits)} \u00b7 ${fmt(p.spread_points, 0)} pts` : "\u2013";
  }
  $("symsel").addEventListener("change", () => { symbol = $("symsel").value; lastChartKey = ""; renderMarketControls(); maybeLoadChart(); });

  TFS.forEach((t) => {
    const b = document.createElement("button");
    b.className = "tfb" + (t === tf ? " active" : "");
    b.textContent = t;
    b.addEventListener("click", () => {
      tf = t; lastChartKey = "";
      document.querySelectorAll(".tfb").forEach((x) => x.classList.toggle("active", x.textContent === tf));
      maybeLoadChart();
    });
    $("tfbtns").appendChild(b);
  });

  function setupChart() {
    if (chart || !window.LightweightCharts) return;
    chart = LightweightCharts.createChart($("chart"), {
      width: $("chart").clientWidth || 320, height: 300,
      layout: { background: { color: "#111111" }, textColor: "#dddddd" },
      grid: { vertLines: { color: "#222222" }, horzLines: { color: "#222222" } },
      timeScale: { timeVisible: true } });
    candleSeries = chart.addCandlestickSeries();
    ema20Series = chart.addLineSeries({ color: "#4aa8ff", lineWidth: 1, priceLineVisible: false });
    ema50Series = chart.addLineSeries({ color: "#ffb347", lineWidth: 1, priceLineVisible: false });
    if (window.ResizeObserver) new ResizeObserver(() => chart.applyOptions({ width: $("chart").clientWidth })).observe($("chart"));
  }

  async function maybeLoadChart() {
    if (!symbol) return;
    const key = symbol + "|" + tf;
    if (key === lastChartKey && Date.now() - lastChartAt < 10000) return;
    const rows = await api("GET", `/rest/v1/chart_data?symbol=eq.${encodeURIComponent(symbol)}&timeframe=in.(${tf},SUMMARY)&select=timeframe,data`);
    const firstDraw = key !== lastChartKey;
    lastChartKey = key; lastChartAt = Date.now();
    const by = {};
    (rows || []).forEach((r) => { by[r.timeframe] = r.data; });
    drawChart(by[tf], firstDraw);
    drawSummary(by.SUMMARY);
  }

  function drawChart(data, firstDraw) {
    if (!candleSeries) return;
    const c = (data && data.candles) || [];
    const d = digitsFor(symbol);
    candleSeries.applyOptions({ priceFormat: { type: "price", precision: d, minMove: Math.pow(10, -d) } });
    candleSeries.setData(c.map((r) => ({ time: r[0], open: r[1], high: r[2], low: r[3], close: r[4] })));
    ema20Series.setData(c.filter((r) => r[5] !== null).map((r) => ({ time: r[0], value: r[5] })));
    ema50Series.setData(c.filter((r) => r[6] !== null).map((r) => ({ time: r[0], value: r[6] })));
    if (firstDraw) chart.timeScale().fitContent();
  }

  function drawSummary(sum) {
    const d = digitsFor(symbol);
    $("summary").querySelector("tbody").innerHTML = sum ? TFS.filter((t) => sum[t]).map((t) =>
      `<tr><td class="l">${t}</td><td>${fmt(sum[t].close, d)}</td><td>${fmt(sum[t].rsi14, 1)}</td><td>${fmt(sum[t].atr14, d)}</td>
       <td class="${esc(sum[t].trend)}">${esc(sum[t].trend)}</td></tr>`).join("") : "";
  }

  // ---------------------------------------------------------------- install as an app, and start
  window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); installEvent = e; $("installBtn").hidden = false; });
  $("installBtn").addEventListener("click", async () => {
    if (!installEvent) return;
    installEvent.prompt();
    try { await installEvent.userChoice; } catch (e) { /* ignore */ }
    installEvent = null; $("installBtn").hidden = true;
  });

  function init() {
    if (!CFG.url || !CFG.key || CFG.key.indexOf("PASTE") === 0) {
      $("login").hidden = false; $("configMsg").hidden = false; $("loginBtn").disabled = true;
      return;
    }
    session = loadSession();
    if (session) startApp(); else showLogin();
    if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => { /* optional */ });
  }
  init();
})();
