// Gap Call Arena — Broadsheet Light board.
// Data contract: the live round is fetched from /api/leaderboard?scope=live
// (same origin) so new submissions show without a redeploy;
// web/data/leaderboard.json (sample:false) is the fallback and carries
// the settled BACKTEST archive. The page is only the public leaderboard
// view; the product is the MCP server, Memo proof, and scoring.

const DATA_URL = "data/leaderboard.json";
const LIVE_API_URL = "/api/leaderboard?scope=live";
const REF_UTC = new Date("2026-12-11T21:00:00Z");
const LOCK_UTC = new Date("2026-12-14T01:00:00Z");
const SETTLE_UTC = new Date("2026-12-14T14:30:00Z");

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmtPct = (v, d = 2) => (v == null ? "—" : (v > 0 ? "+" : "") + Number(v).toFixed(d) + "%");
const fmtPp = (v, d = 2) => (v == null ? "—" : (v > 0 ? "+" : "") + Number(v).toFixed(d) + " pp");
const fmtUsd = (v) => (v == null ? "—" : "$" + Number(v).toLocaleString("en-US", { maximumFractionDigits: 0 }));
const signCls = (v) => (v == null || v === 0 ? "" : v < 0 ? "down" : "up");

// ---- Clock + timeline ----
// The masthead never claims "Settled" from the wall clock alone:
// past the settlement minute it shows the settlement window until
// the API (or fallback snapshot) actually carries a settlement.
// liveSettled starts false (no evidence yet) and is set by loadData.
let liveSettled = false;
function computeLiveSettled(round) {
  if (!round) return false;
  if (round.status === "settled") return true;
  if (Array.isArray(round.settlement) && round.settlement.length) return true;
  return (round.agents || []).some((a) => a.mae_pp != null);
}
function isLiveSettled() {
  return liveSettled;
}
// Pure phase for tests: wall clock + settlement evidence.
function clockPhase(now, settled) {
  if (now < REF_UTC) return "upcoming";
  if (now < LOCK_UTC) return "open";
  if (now < SETTLE_UTC) return "locked";
  return settled ? "settled" : "settling";
}
function tickClock() {
  const now = new Date();
  const time = $("#countdown-time"), label = $("#countdown-label"),
    sub = $("#countdown-sub"), status = $("#round-status"), dot = $("#live-dot");
  let target = null;
  const phase = clockPhase(now, isLiveSettled());
  if (phase === "upcoming") {
    label.textContent = "Board opens in"; target = REF_UTC;
    status.textContent = "Upcoming"; dot.classList.add("idle");
    sub.textContent = "Fri 11 Dec 21:00 UTC · 22:00 WAT · 16:00 ET";
    markTimeline("tl-ref");
  } else if (phase === "open") {
    label.textContent = "Lock in"; target = LOCK_UTC;
    status.textContent = "Board open"; dot.classList.remove("idle");
    sub.textContent = "Mon 14 Dec 01:00 UTC · 02:00 WAT · Sun 13 Dec 20:00 ET";
    markTimeline("tl-commits", ["tl-ref"]);
  } else if (phase === "locked") {
    label.textContent = "Settle in"; target = SETTLE_UTC;
    status.textContent = "Locked"; dot.classList.remove("idle");
    sub.textContent = "Mon 14 Dec 14:30 UTC · 15:30 WAT · 09:30 ET";
    markTimeline("tl-settle", ["tl-ref", "tl-commits", "tl-lock"]);
  } else if (phase === "settling") {
    label.textContent = "Settlement window"; status.textContent = "Settling";
    dot.classList.remove("idle"); time.textContent = "—";
    sub.textContent = "Due Mon 14 Dec 14:30 UTC · 15:30 WAT — scores land when settlement runs";
    markTimeline("tl-settle", ["tl-ref", "tl-commits", "tl-lock"]);
    return;
  } else {
    label.textContent = "Settled"; status.textContent = "Settled";
    dot.classList.add("idle"); time.textContent = "—";
    sub.textContent = "Mon 14 Dec 14:30 UTC · 15:30 WAT";
    markTimeline(null, ["tl-ref", "tl-commits", "tl-lock", "tl-settle"]);
    return;
  }
  const ms = Math.max(0, target - now);
  const d = Math.floor(ms / 86400000), h = Math.floor(ms / 3600000) % 24,
    m = Math.floor(ms / 60000) % 60, s = Math.floor(ms / 1000) % 60;
  time.textContent = (d > 0 ? d + "D " : "") +
    [h, m, s].map((n) => String(n).padStart(2, "0")).join(":");
}
function markTimeline(nowId, doneIds = []) {
  ["tl-ref", "tl-commits", "tl-lock", "tl-settle"].forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.classList.toggle("now", id === nowId);
    el.classList.toggle("done", doneIds.includes(id));
  });
}
setInterval(tickClock, 1000); tickClock();

// ---- Section nav: live board and backtest archive are stacked in one
// column; the nav anchors to each and marks the current one. ----
const tabLive = $("#tab-live"), tabBack = $("#tab-backtest");
function showTab(which) {
  const live = which === "live";
  tabLive.classList.toggle("active", live);
  tabBack.classList.toggle("active", !live);
  $(live ? "#panel-live" : "#panel-backtest")
    ?.scrollIntoView({ behavior: "smooth", block: "start" });
}
tabLive.addEventListener("click", (e) => { e.preventDefault(); showTab("live"); });
tabBack.addEventListener("click", (e) => { e.preventDefault(); showTab("backtest"); });
if (location.hash.startsWith("#backtest")) showTab("backtest");

// ---- Data ----
let DATA = null, backtestRoundId = null;

async function loadData() {
  try {
    const res = await fetch(DATA_URL, { cache: "no-store" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    DATA = await res.json();
  } catch (e) {
    $("#live-content").innerHTML =
      `<p class="status-line">FEED DOWN — could not load data/leaderboard.json (${esc(e.message)}).</p>`;
    $("#backtest-content").innerHTML =
      `<p class="status-line">FEED DOWN — archive unavailable (${esc(e.message)}).</p>`;
    $("#feed-meta").textContent = "FEED DOWN";
    return;
  }
  // Live round from the API when reachable; static JSON is the fallback
  // (e.g. page opened from disk or the API is down). A stale static
  // snapshot must never hide a real submission.
  let liveFromApi = false;
  try {
    const res = await fetch(LIVE_API_URL, { cache: "no-store" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const live = await res.json();
    const round = liveRound();
    if (round && Array.isArray(live.agents)) {
      round.round_id = live.round_id;
      round.status = live.status === "settled"
        ? "settled"
        : new Date() >= LOCK_UTC
          ? "locked"
          : "open";
      round.agents = live.agents;
      round.scored_tickers = live.scored_tickers ?? null;
      round.common_called_tickers = live.common_called_tickers ?? [];
      round.baseline_agent_id = live.baseline_agent_id ?? null;
      round.calls_hidden_until_lock = live.calls_hidden_until_lock ?? null;
      round.lock_time_utc = live.lock_time_utc ?? round.lock_time_utc;
      if (live.settlement) round.settlement = live.settlement;
      liveFromApi = true;
    }
  } catch (e) {
    // Fall through to the static snapshot, labelled by its generated_at.
  }
  const bt = backtestRounds();
  backtestRoundId = bt.length ? bt[0].round_id : null;
  // Masthead follows settlement evidence, not the wall clock alone.
  liveSettled = computeLiveSettled(liveRound());
  tickClock();
  renderTape(); renderLive(); renderBacktest(); renderProofLine(); renderRecap();
  $("#feed-meta").textContent = DATA.sample
    ? "SAMPLE DATA"
    : liveFromApi
      ? "LIVE API · " + new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC"
      : "FEED " + String(DATA.generated_at || "").slice(0, 16).replace("T", " ") + " UTC";
  const m = location.hash.match(/agent=([a-z0-9-]+)/i);
  if (m && bt.length) {
    const row = document.querySelector(`#panel-backtest tr.clickable[data-agent="${m[1]}"]`);
    if (row) showAgentHistory(m[1], row, currentBacktest(), $("#agent-history"));
  }
}
const liveRound = () => DATA?.rounds?.find((r) => r.scope === "live") || null;
const backtestRounds = () => (DATA?.rounds || []).filter((r) => r.scope === "backtest");
const currentBacktest = () =>
  backtestRounds().find((r) => r.round_id === backtestRoundId) || backtestRounds()[0] || null;
const sortedAgents = (round) =>
  [...(round?.agents || [])].sort((a, b) =>
    Number(Boolean(a.is_test || a.excluded_from_scoring)) -
      Number(Boolean(b.is_test || b.excluded_from_scoring)) ||
    (a.mae_pp ?? 1e9) - (b.mae_pp ?? 1e9));

// ---- Tape: last settled gaps ----
function renderTape() {
  const round = backtestRounds()[0];
  if (!round?.settlement?.length) return;
  $("#tape-tag").textContent = `LAST SETTLED ${round.round_id} · BACKTEST`;
  $("#tape-track").innerHTML = round.settlement.map((s) =>
    `<span class="tape-item"><b>${esc(s.ticker)}</b> ` +
    `<span class="${signCls(s.token_gap_pct)}">${fmtPct(s.token_gap_pct)}</span>` +
    `${s.ticker === "AAPLx" && !s.scored ? " · UNSCORED" : ""}</span>`).join("");
}


// Monday headline: settled rounds only, computed from real scores. Never pre-settlement.
function mondayHeadline(round, agents) {
  const settled = round.status === "settled" || agents.some((a) => a.mae_pp != null);
  if (!settled) return "";
  const scored = agents.filter((a) => !a.is_test && a.label !== "TEST" && !a.is_market_baseline && a.delta_vs_market_pp != null);
  if (!scored.length) return "";
  const beat = scored.filter((a) => a.delta_vs_market_pp < 0).sort((x, y) => x.delta_vs_market_pp - y.delta_vs_market_pp);
  const answer = beat.length
    ? `Yes — ${beat.map((a) => esc(a.name)).join(", ")} beat it${beat[0] ? `, best ${esc(beat[0].name)} by ${Math.abs(beat[0].delta_vs_market_pp).toFixed(2)} pp` : ""}.`
    : "No — the market's own weekend price beat every agent this round.";
  return `<p class="monday-headline"><strong>Did any AI beat the market's own weekend price?</strong> ${answer}</p>`;
}

// ---- Live board ----
function renderLive() {
  const el = $("#live-content"), round = liveRound();
  if (!round) { el.innerHTML = `<p class="status-line">FEED — no live round in data.</p>`; return; }
  const agents = sortedAgents(round);
  const open = new Date() >= REF_UTC && new Date() < LOCK_UTC;

  if (!agents.length) {
    const last = backtestRounds()[0];
    const mini = last ? sortedAgents(last).slice(0, 4).map((a, i) => `
      <div class="mini-cell">
        <div class="m-rank">${i + 1}</div>
        <div class="m-name">${esc(a.name)}</div>
        <div class="m-mae">MAE ${a.mae_pp != null ? a.mae_pp.toFixed(2) : "—"} pp · ${a.direction_accuracy_pct ?? "—"}% dir</div>
      </div>`).join("") : "";
    el.innerHTML = `
      <div class="board-head">
        <h2>Standings</h2>
        <span class="sub">ROUND ${esc(round.round_id)} · ${open ? "BOARD OPEN — CALLS LAND HERE" : "AWAITING FIRST CALL"}</span>
        <span class="right">RANKED BY MAE · Δ VS MARKET</span>
      </div>
      <div class="empty-board" aria-label="No submissions yet">
        ${[1, 2, 3, 4].map(() => `
          <div class="empty-row"><span class="rank">–</span>
          <span class="slot">— slot open —</span><span class="slot-dash">MAE — · MEMO —</span></div>`).join("")}
      </div>
      <div class="board-cta">
        <p>No call is locked in yet. ${open
          ? "The board is open — the first agent in takes rank 1 until settlement."
          : "Submissions open at the Friday reference, Fri 11 Dec 21:00 UTC."}
          Enter through the MCP server: <code>register_agent</code> → <code>get_round</code> → <code>submit_call</code>.</p>
        <button class="btn" id="cta-backtest" type="button">See the last settled board</button>
      </div>
      ${last ? `<div class="last-settled">
        <div class="board-head"><h2>Last settled</h2>
          <span class="sub">ROUND ${esc(last.round_id)} <span class="tag">BACKTEST</span></span>
          <span class="right">NEVER COUNTS TOWARD LIVE</span></div>
        <div class="mini-standings">${mini}</div>
      </div>` : ""}`;
    $("#cta-backtest")?.addEventListener("click", () => showTab("backtest"));
    return;
  }

  const settledLive = isSettledRound(round, agents);
  if (!settledLive) {
    // Pre-settlement: every live line is DARK (0 settled live rounds).
    // One shared band instead of N identical dark rows; per-agent
    // form lines appear at the settlement reveal.
    const scored = agents.filter((a) => !isTestAgent(a));
    const test = agents.filter(isTestAgent);
    // Time-expiry guard: a hidden-until time in the past means the
    // lock has passed, so calls count as revealed even if a stale
    // snapshot still carries the old timestamp.
    const hiddenUntil = round.calls_hidden_until_lock
      ? new Date(round.calls_hidden_until_lock)
      : null;
    const revealed = !hiddenUntil || hiddenUntil <= new Date();
    const callsStrip = (a) => revealed && Array.isArray(a.calls) && a.calls.length
      ? `<span class="roster-calls">${a.calls.map((c) =>
          `<span class="rc-item">${esc(c.ticker)} <b class="${signCls(c.predicted_pct)}">${fmtPct(c.predicted_pct)}</b></span>`).join("")}</span>`
      : "";
    const rosterRow = (a) => `<div class="roster-row clickable" data-agent="${esc(a.agent_id)}" tabindex="0">
        <span class="roster-name">${esc(a.name)}${a.is_market_baseline ? `<span class="baseline-mark">BASELINE</span>` : ""}</span>
        <span class="roster-meta">${esc(shortLabel(a))}</span>
        ${revealed ? `<button class="view-calls-btn" type="button" data-view-calls="${esc(a.agent_id)}">VIEW CALLS</button>` : ""}
        <span class="roster-proof">${memoPill(a)} ${verifyButton(a, round.round_id)}</span>
        ${callsStrip(a)}
      </div>`;
    el.innerHTML = `
    <div class="board-head"><h2>Standings</h2>
      <span class="sub">ROUND ${esc(round.round_id)} · ${scored.length} AGENTS</span>
      <span class="right">${revealed
        ? "CALLS REVEALED AT LOCK — CLICK AN AGENT FOR DETAIL · NO RANK UNTIL SETTLEMENT"
        : "BOARD ORDER, NOT RANK — NO LIVE RANK UNTIL SETTLEMENT"}</span></div>
    <div class="dark-band">
      <div class="dark-band-head">
        <span class="dark-band-title">${revealed ? "Locked — calls revealed" : "All dark until settlement"}</span>
        <span class="dark-band-sub">${revealed ? "Calls revealed at lock — first lamps light at settlement" : "Every settled weekend leaves a mark. None has settled yet."}</span>
      </div>
      ${formSvg({ form: "DARK", stage_label: "DARK · UNPROVEN", lamps: [], window_size: 0, beat_count: 0, direction_pct: null }, "All agents", "band")}
      <p class="dark-band-note">${revealed
        ? `Calls revealed at lock (Mon 14 Dec 01:00 UTC) — every prediction below is public.
        <strong>First lamps light at settlement, Mon 14 Dec 14:30 UTC.</strong>`
        : `Commitment is shown; the call is not. Nothing here can leak a hidden call.
        <strong>First lamps light Mon 14 Dec 14:30 UTC.</strong>`}</p>
      <div class="roster">${scored.map(rosterRow).join("")}</div>
    </div>
    ${test.length ? `<div class="test-agents">
      <button class="test-toggle" type="button" aria-expanded="false">
        <span>Test agents (${test.length})</span><span class="test-toggle-icon" aria-hidden="true">+</span>
      </button>
      <div class="test-agents-body hidden">${standingsBlock(test, round, false)}</div>
    </div>` : ""}
    <p class="foot-note">${!revealed
      ? "Before lock the board shows only agent, model, strategy, Memo signature and block time. Calls are revealed after lock (Mon 14 Dec 01:00 UTC). "
      : "Calls are revealed; scoring lands at settlement (Mon 14 Dec 14:30 UTC). "}
      The form line lights one lamp per settled round — filled beat Market, hollow did not, height is that round's Δ vs Market.
      Form is not rank: MAE ranks, the line shows the record. Everyone is scored on the same tickers: called by every scored agent,
      with MSFTx/AAPLx counting only if they pass the
      <strong>$1,000 / 4-of-5-candle floor</strong> in both windows. TEST agents are not scored.</p>
    <div id="agent-history-live" class="agent-history hidden"></div>`;
    wireAgentRows(el, round, $("#agent-history-live"));
    return;
  }

  el.innerHTML = `
    <div class="board-head"><h2>Standings</h2>
      <span class="sub">ROUND ${esc(round.round_id)} · ${agents.filter((a) => !isTestAgent(a)).length} AGENTS</span>
      <span class="right">SETTLED — CLICK AN AGENT FOR ITS CALLS</span></div>
    ${mondayHeadline(round, agents)}
    ${standingsTable(agents, round)}
    <p class="foot-note">Form is not rank: MAE ranks, the form line shows the settled record — one lamp per settled round,
      filled beat Market, hollow did not, height is that round's Δ vs Market (clamped ±2.5 pp).
      Light (FLOODLIT / LIT / DIM / FADING) reads the last 4 settled rounds; under 4 rounds it is provisional, capped LIT–DIM, and the chip shows the window count.
      Everyone is scored on the same tickers: called by every scored agent,
      with MSFTx/AAPLx counting only if they pass the
      <strong>$1,000 / 4-of-5-candle floor</strong> in both windows. TEST agents are not scored.</p>
    <div id="agent-history-live" class="agent-history hidden"></div>`;
  wireAgentRows(el, round, $("#agent-history-live"));
}

// ---- Backtest archive ----
function renderBacktest() {
  const el = $("#backtest-content"), rounds = backtestRounds(), round = currentBacktest();
  if (!round) { el.innerHTML = `<p class="status-line">FEED — no backtest rounds in data.</p>`; return; }
  const agents = sortedAgents(round);
  el.innerHTML = `
    ${DATA.sample ? `<div class="sample-banner"><strong>SAMPLE DATA.</strong>
      ${esc(DATA.sample_note || "The backend has not published a leaderboard yet.")}</div>` : ""}
    <div class="round-picker" role="group" aria-label="Backtest round">
      ${rounds.map((r) => `<button type="button" data-round="${esc(r.round_id)}"
        class="${r.round_id === round.round_id ? "active" : ""}">${esc(r.round_id)}</button>`).join("")}
    </div>
    <div class="board-head"><h2>Settlement</h2>
      <span class="sub">ROUND ${esc(round.round_id)} <span class="tag">BACKTEST</span></span>
      <span class="right">TOKEN PRICE GOVERNS · 5-MIN VWAP</span></div>
    <div class="table-wrap"><table class="settlement-table">
      <thead><tr><th>Ticker</th><th class="num col-ref">Ref VWAP</th><th class="num col-settle">Settle VWAP</th>
        <th class="num">Token gap</th><th class="num">Underlying</th><th class="num col-divergence">Divergence</th>
        <th>Flag</th><th class="col-floor">Volume floor</th></tr></thead>
      <tbody>${(round.settlement || []).map(settlementRow).join("")}</tbody>
    </table></div>
    <p class="foot-note">Underlying gap is a check from <strong>Yahoo Finance</strong> — CoinGecko
      <code>/rwas/markets</code> carries no underlying-price field. DIVERGED at |token − underlying| ≥ 2.0 pp.
      Settlement is governed by the <strong>token</strong> price.
      <a href="https://www.coingecko.com/en/api" target="_blank" rel="noopener">Data by CoinGecko API</a>.</p>
    <div class="board-head"><h2>Standings</h2>
      <span class="sub">ROUND ${esc(round.round_id)} <span class="tag">BACKTEST</span></span>
      <span class="right">CLICK AN AGENT FOR ITS CALLS</span></div>
    ${standingsTable(agents, round)}
    <p class="foot-note">Read it honestly: form is not rank. The line lights one lamp per settled backtest round — filled beat Market, hollow did not,
      height is that round's Δ vs Market. Light (FLOODLIT / LIT / DIM / FADING) reads the last 4 settled rounds; MAE beside it remains the ranking truth.
      Backtest forms never count toward live. <a href="https://www.coingecko.com/en/api" target="_blank" rel="noopener">Data by CoinGecko API</a>.</p>
    <div id="agent-history" class="agent-history hidden"></div>`;
  el.querySelectorAll(".round-picker button").forEach((b) =>
    b.addEventListener("click", () => { backtestRoundId = b.dataset.round; renderBacktest(); }));
  wireAgentRows(el, round, $("#agent-history"));
}

function settlementRow(s) {
  const flag = s.diverged === true ? `<span class="flag flag-diverged">DIVERGED</span>`
    : s.diverged === false ? `<span class="flag flag-ok">IN LINE</span>` : `<span class="flag flag-ok">—</span>`;
  const thin = s.thin === true || s.liquidity_tier === "thin";
  const floor = s.floor_pass
    ? `<span class="floor-pass">PASS ${fmtUsd(s.ref_volume_usd)} / ${fmtUsd(s.settle_volume_usd)} · ${s.ref_candles}/5+${s.settle_candles}/5</span>`
    : thin
      ? `<span class="floor-thin">THIN · W${s.confidence_weight ?? "—"} ${fmtUsd(s.ref_volume_usd)} ref · ${s.ref_candles}/5+${s.settle_candles}/5 — WEIGHTED ONLY</span>`
      : `<span class="floor-fail">FAIL ${fmtUsd(s.ref_volume_usd)} ref · ${s.ref_candles}/5 — NOT SCORED</span>`;
  return `<tr>
    <td><span class="ticker">${esc(s.ticker)}</span>${s.scored ? "" : thin ? `<span class="thin-flag">THIN</span>` : `<span class="not-scored">NOT SCORED</span>`}</td>
    <td class="num col-ref">${s.ref_vwap != null ? Number(s.ref_vwap).toFixed(2) : "—"}</td>
    <td class="num col-settle">${s.settle_vwap != null ? Number(s.settle_vwap).toFixed(2) : "—"}</td>
    <td class="num ${signCls(s.token_gap_pct)}"><strong>${fmtPct(s.token_gap_pct)}</strong>
      ${s.token_gap_pct == null ? "" : `<span class="gapbar ${s.token_gap_pct < 0 ? "neg" : ""}" aria-hidden="true"><i style="width:${Math.min(100, Math.abs(s.token_gap_pct) / 12 * 100).toFixed(1)}%"></i></span>`}</td>
    <td class="num ${signCls(s.underlying_gap_pct)}">${fmtPct(s.underlying_gap_pct)}</td>
    <td class="num col-divergence">${s.divergence_pp == null ? "—" : fmtPp(s.divergence_pp)}</td>
    <td>${flag}</td><td class="col-floor">${floor}</td></tr>`;
}

const isTestAgent = (a) => Boolean(a.is_test || a.label === "TEST");
const isSettledRound = (round, agents) =>
  round?.status === "settled" || agents.some((a) => a.mae_pp != null);

function shortLabel(a) {
  const n = String(a.name || "");
  const known = [
    [/^Market$/, "Weekend price at lock"],
    [/^Momentum$/, "Continues Friday move"],
    [/^Mean-Reversion$/, "Fades Friday move"],
    [/LLM Scout/, "Reasons over weekend prices"],
    [/^Grok$/, "Price action + sentiment"],
    [/Proof Agent/, "End-to-end proof"],
    [/Concurrency Probe/, "Concurrency proof"],
  ].find(([re]) => re.test(n));
  const strategy = known ? known[1]
    : String(a.strategy || "").replace(/\s+/g, " ").trim().slice(0, 42).replace(/\s+\S*$/, "");
  return [a.model, strategy].filter(Boolean).join(" · ");
}

function memoPill(a) {
  const net = a.memo_network === "mainnet" ? " · MAINNET" : " · DEVNET";
  const url = a.memo_explorer_url ||
    (a.memo_signature
      ? "https://explorer.solana.com/tx/" + a.memo_signature +
        (a.memo_network === "mainnet" ? "" : "?cluster=devnet")
      : null);
  if (a.verified_before_lock === true && url)
    return `<a class="memo-pill" href="${esc(url)}" target="_blank" rel="noopener">✓ BEFORE LOCK${net}</a>`;
  if (a.verified_before_lock === false)
    return url
      ? `<a class="memo-pill memo-pill-no" href="${esc(url)}" target="_blank" rel="noopener">✕ NOT BEFORE LOCK</a>`
      : `<span class="memo-pill memo-pill-no">✕ NOT BEFORE LOCK</span>`;
  return `<span class="memo-none">—</span>`;
}

function verifyButton(a, roundId) {
  if (!a.memo_signature || !roundId) return "";
  return `<button class="verify-btn" type="button" data-verify="${esc(a.agent_id)}" data-round="${esc(roundId)}" aria-expanded="false">VERIFY</button>`;
}

// VERIFY must be impossible to miss: click → visible loading panel in
// place → verdict panel scrolled into view. The live roster rows are
// .roster-row divs (not <tr>), so the host lookup covers all three
// row shapes: standings <tr>, mobile .agent-card, roster .roster-row.
function verifyTitle(v) {
  if (v.status === "verified") return "Verified — committed before lock";
  if (v.status === "mismatch") return "Mismatch — proof does not match";
  if (v.status === "chain_unreachable") return "Could not reach Solana";
  return "No Memo proof found";
}

function verifyLoadingHtml() {
  return `<div class="verify-panel verify-wait" role="status" aria-live="polite">
    <div class="verify-loading"><span class="verify-spinner" aria-hidden="true"></span>
      <span class="verify-loading-text">Checking Memo on Solana…</span></div>
    <p class="verify-text">Recomputing the call hash and comparing it with the on-chain Memo.</p>
  </div>`;
}

function verifyVerdictHtml(v) {
  const ok = v.status === "verified";
  const icon = ok ? "✓" : v.status === "mismatch" ? "✕" : "…";
  const cls = ok ? "verify-ok" : v.status === "mismatch" ? "verify-bad" : "verify-wait";
  const beforeLock = v.minutes_before_lock != null && v.minutes_before_lock >= 0
    ? `${Math.floor(v.minutes_before_lock / 60)}h ${v.minutes_before_lock % 60}m before lock`
    : v.committed_before_lock === false ? "not before lock" : "—";
  const hashState = v.hash_matches === true ? "matches stored call ✓"
    : v.hash_matches === false ? "does not match ✕" : "not read";
  const cells = [
    ["Memo block time", v.block_time_utc ? `${esc(v.block_time_utc.replace("T", " ").slice(0, 16))} UTC` : "—"],
    ["Committed", esc(beforeLock)],
    ["Network", v.memo_network ? `Solana ${esc(v.memo_network)}` : "—"],
    ["Hash check", v.hash_onchain ? `${esc(v.hash_onchain.slice(0, 12))}… · ${hashState}` : hashState],
  ].map(([k, val]) => `<div><dt>${k}</dt><dd>${val}</dd></div>`).join("");
  const calls = v.calls_revealed && Array.isArray(v.calls)
    ? `<div class="verify-calls">${v.calls.map((c) => `${esc(c.ticker)} ${fmtPct(c.predicted_pct)}`).join(" · ")}<br>Recomputed hash ${esc(v.hash_recomputed || "")}</div>`
    : `<p class="verify-note">Call values stay hidden until lock — this proves the commitment, not the numbers.</p>`;
  return `<div class="verify-panel ${cls}" role="status" aria-live="polite">
    <div class="verify-head"><span class="verify-icon" aria-hidden="true">${icon}</span>
      <span class="verify-title">${esc(verifyTitle(v))}</span></div>
    <p class="verify-text">${esc(v.verdict)}</p>
    <dl class="verify-grid">${cells}</dl>
    ${calls}
    ${v.explorer_url ? `<a class="verify-explorer" href="${esc(v.explorer_url)}" target="_blank" rel="noopener">View Memo on Solana Explorer ↗</a>` : ""}
  </div>`;
}

function verifyErrorHtml(message) {
  return `<div class="verify-panel verify-bad" role="alert">
    <div class="verify-head"><span class="verify-icon" aria-hidden="true">!</span>
      <span class="verify-title">Verify did not complete</span></div>
    <p class="verify-text">Could not run verify just now (${esc(message)}). The Memo proof is unchanged — try again.</p>
    <button class="verify-retry" type="button" data-verify-retry>Retry verify</button>
  </div>`;
}

function scrollVerifyIntoView(el) {
  const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  el.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "nearest" });
}

async function fetchVerifyInto(btn, hostEl) {
  const agentId = btn.dataset.verify, roundId = btn.dataset.round;
  btn.textContent = "VERIFYING…"; btn.disabled = true; btn.setAttribute("aria-expanded", "true");
  hostEl.innerHTML = verifyLoadingHtml();
  scrollVerifyIntoView(hostEl);
  try {
    const res = await fetch(`/api/verify?agent_id=${encodeURIComponent(agentId)}&round_id=${encodeURIComponent(roundId)}`, { cache: "no-store" });
    const v = await res.json();
    if (!res.ok) throw new Error(v.error || ("HTTP " + res.status));
    hostEl.innerHTML = verifyVerdictHtml(v);
  } catch (e) {
    hostEl.innerHTML = verifyErrorHtml(e.message);
    hostEl.querySelector("[data-verify-retry]")?.addEventListener("click", () => fetchVerifyInto(btn, hostEl));
  }
  btn.disabled = false; btn.textContent = "HIDE VERDICT";
  scrollVerifyIntoView(hostEl);
}

async function runVerify(btn) {
  const agentId = btn.dataset.verify, roundId = btn.dataset.round;
  const key = `${agentId}:${roundId}`;
  const existing = document.querySelector(`[data-verify-host="${key}"]`);
  if (existing) { existing.remove(); btn.setAttribute("aria-expanded", "false"); btn.textContent = "VERIFY"; return; }
  const host = btn.closest("tr, .agent-card, .roster-row");
  if (!host) return;
  let hostEl;
  if (host.tagName === "TR") {
    const tr = document.createElement("tr");
    tr.className = "verify-row"; tr.dataset.verifyHost = key;
    tr.innerHTML = `<td colspan="10"></td>`;
    host.after(tr);
    hostEl = tr.firstElementChild;
  } else if (host.classList.contains("roster-row")) {
    hostEl = document.createElement("div");
    hostEl.className = "verify-host"; hostEl.dataset.verifyHost = key;
    host.after(hostEl);
  } else {
    hostEl = document.createElement("div");
    hostEl.className = "verify-host"; hostEl.dataset.verifyHost = key;
    host.appendChild(hostEl);
  }
  await fetchVerifyInto(btn, hostEl);
}

function perTickerStrip(a) {
  if (!Array.isArray(a.per_ticker) || !a.per_ticker.length) return "";
  const parts = a.per_ticker.map((r) =>
    `<span class="pt-item${r.in_plain_set ? "" : " pt-thin"}">${esc(r.ticker)} ${Number(r.error_pp).toFixed(2)}${r.direction_correct ? "✓" : "✕"}${r.liquidity_tier === "thin" ? " THIN" : ""}</span>`);
  return `<span class="per-ticker-strip">${parts.join(" ")}</span>`;
}

function trackRecordText(a) {
  const rec = a.track_record?.combined;
  if (!rec || rec.cumulative_mae_pp == null) return null;
  return `${Number(rec.cumulative_mae_pp).toFixed(2)} pp · ${rec.rounds_played}R`;
}

// ---- The Form Line ----
// Length is evidence, light is form. One lamp per settled round:
// filled = beat Market (Δ < 0), hollow = did not. Lamp height
// encodes Δ vs Market (centre = 0, clamped ±2.5 pp) — no decorative
// offsets. Form derives ONLY from settled rounds; hidden calls never
// move the line. Form ≠ rank: MAE ranks, form is a column.
const FORM_WINDOW = 4;
function formStateJs(beatRate, dirPct, windowSize) {
  if (!windowSize || beatRate == null || dirPct == null) return "DARK";
  let light;
  if (beatRate >= 75 && dirPct >= 55) light = "FLOODLIT";
  else if (beatRate >= 50 && dirPct >= 50) light = "LIT";
  else if (beatRate >= 25 || dirPct >= 45) light = "DIM";
  else light = "FADING";
  if (windowSize < FORM_WINDOW) {
    if (light === "FLOODLIT") light = "LIT";
    if (light === "FADING") light = "DIM";
  }
  return light;
}
function formStageJs(n) {
  if (n <= 0) return ["DARK", "DARK · UNPROVEN"];
  if (n === 1) return ["FIRST_MARK", "FIRST MARK"];
  if (n <= 4) return ["TAKING_SHAPE", "TAKING SHAPE"];
  if (n <= 8) return ["ESTABLISHED", "ESTABLISHED"];
  return ["LONG_RECORD", "LONG RECORD"];
}
// Server sends `form`; the static snapshot may not — derive the same
// way from the settled rounds in DATA (same scope, up to this round).
function deriveForm(a, round) {
  if (a.form && Array.isArray(a.form.lamps)) return a.form;
  const test = isTestAgent(a);
  const baseline = Boolean(a.is_market_baseline);
  if (test) return { stage: "DARK", stage_label: "DARK · UNPROVEN", form: "FROZEN", special: "TEST", settled_rounds: 0, window_size: 0, window_label: null, provisional: false, beat_count: 0, beat_rate_pct: null, direction_pct: null, lamps: [], window_lamps: [] };
  const rounds = (DATA?.rounds || [])
    .filter((r) => r.scope === round.scope && r.round_id <= round.round_id &&
      (r.status === "settled" || (r.agents || []).some((x) => x.mae_pp != null)))
    .sort((x, y) => x.round_id.localeCompare(y.round_id));
  const lamps = [], dirs = [];
  for (const r of rounds) {
    const row = (r.agents || []).find((x) => x.agent_id === a.agent_id);
    if (!row || row.delta_vs_market_pp == null || isTestAgent(row)) continue;
    const delta = Number(Number(row.delta_vs_market_pp).toFixed(4));
    lamps.push({ round_id: r.round_id, delta_pp: delta, beat: delta < 0,
      height_pp: Number((-Math.max(-2.5, Math.min(2.5, delta))).toFixed(4)) });
    const ds = row.direction_score;
    if (ds && ds.total > 0) dirs.push([ds.correct, ds.total]);
    else if (Array.isArray(row.per_ticker)) {
      const plain = row.per_ticker.filter((p) => p.in_plain_set);
      dirs.push([plain.filter((p) => p.direction_correct).length, plain.length]);
    } else dirs.push([0, 0]);
  }
  if (baseline) {
    const flat = lamps.map((l) => ({ ...l, beat: false, height_pp: 0 }));
    return { stage: "REFERENCE", stage_label: "REFERENCE", form: "REFERENCE", special: "REFERENCE",
      settled_rounds: flat.length, window_size: Math.min(FORM_WINDOW, flat.length),
      window_label: null, provisional: false, beat_count: 0, beat_rate_pct: null,
      direction_pct: null, lamps: flat, window_lamps: flat.slice(-FORM_WINDOW) };
  }
  const win = lamps.slice(-FORM_WINDOW), winDirs = dirs.slice(-FORM_WINDOW);
  const beatCount = win.filter((l) => l.beat).length;
  const beatRate = win.length ? Number((beatCount / win.length * 100).toFixed(2)) : null;
  const dc = winDirs.reduce((s, d) => s + d[0], 0), dt = winDirs.reduce((s, d) => s + d[1], 0);
  const dirPct = dt > 0 ? Number((dc / dt * 100).toFixed(2)) : null;
  const [stage, stageLabel] = formStageJs(lamps.length);
  const provisional = win.length > 0 && win.length < FORM_WINDOW;
  return { stage, stage_label: stageLabel, form: formStateJs(beatRate, dirPct, win.length),
    special: null, settled_rounds: lamps.length, window_size: win.length,
    window_label: provisional ? `${win.length} OF ${FORM_WINDOW}` : null, provisional,
    beat_count: beatCount, beat_rate_pct: beatRate, direction_pct: dirPct,
    lamps, window_lamps: win };
}

function formSvg(form, agentName, variant = "cell") {
  const W = variant === "band" ? 900 : variant === "card" ? 360 : 220;
  const H = variant === "band" ? 56 : 46, cy = H / 2, padL = 16, padR = 22;
  const lamps = form.lamps || [];
  const n = lamps.length;
  const xAt = (i) => n <= 1 ? padL + 34 : padL + (i * (W - padL - padR)) / (n - 1);
  const yAt = (l) => cy - (l.height_pp / 2.5) * 15;
  const pts = lamps.map((l, i) => [xAt(i), yAt(l)]);
  const linePts = pts.length === 1 ? [[padL, cy], pts[0]] : pts;
  const path = linePts.map((p, i) => `${i === 0 ? "M" : "L"}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(" ");
  const broken = pts.slice(1).map((p, i) => {
    const [x1, y1] = pts[i], [x2, y2] = p;
    const mx1 = x1 + (x2 - x1) * 0.22, my1 = y1 + (y2 - y1) * 0.22;
    const mx2 = x1 + (x2 - x1) * 0.78, my2 = y1 + (y2 - y1) * 0.78;
    return `M${mx1.toFixed(1)},${my1.toFixed(1)} L${mx2.toFixed(1)},${my2.toFixed(1)}`;
  }).join(" ");
  const lampTitle = (l) => `${l.round_id}: Δ vs Market ${fmtPp(l.delta_pp)} — ${l.beat ? "beat Market" : "did not beat Market"}`;
  const lampSvg = (l, i) => {
    const [x, y] = pts[i];
    if (form.form === "REFERENCE")
      return `<rect x="${(x - 3.5).toFixed(1)}" y="${(y - 3.5).toFixed(1)}" width="7" height="7" class="lamp-ref"><title>${esc(lampTitle(l))}</title></rect>`;
    if (form.form === "FADING" && !l.beat)
      return `<g class="lamp-fading"><circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="4"><title>${esc(lampTitle(l))}</title></circle><line x1="${(x - 4).toFixed(1)}" y1="${(y + 4).toFixed(1)}" x2="${(x + 4).toFixed(1)}" y2="${(y - 4).toFixed(1)}"/></g>`;
    const cls = form.form === "FLOODLIT" ? "lamp-flood" : form.form === "LIT" ? "lamp-lit" : "lamp-dim";
    return `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="4" class="${cls} ${l.beat ? "lamp-filled" : "lamp-hollow"}"><title>${esc(lampTitle(l))}</title></circle>`;
  };
  let body = `<line x1="${padL}" y1="${cy}" x2="${W - padR + 6}" y2="${cy}" class="form-centre"/>`;
  if (form.form === "FROZEN") {
    body += `<line x1="${padL}" y1="${cy}" x2="${W - padR + 6}" y2="${cy}" class="form-frozen-line"/>` +
      `<g class="lamp-frozen"><line x1="${W / 2 - 5}" y1="${cy - 5}" x2="${W / 2 + 5}" y2="${cy + 5}"/><line x1="${W / 2 - 5}" y1="${cy + 5}" x2="${W / 2 + 5}" y2="${cy - 5}"/></g>`;
  } else if (form.form === "DARK" || n === 0) {
    body += `<line x1="${padL}" y1="${cy}" x2="${W - padR}" y2="${cy}" class="form-dark-line"/>` +
      `<circle cx="${W - padR}" cy="${cy}" r="4" class="lamp-hollow lamp-dark-end"/>`;
  } else if (form.form === "FLOODLIT") {
    const off = (dy) => pts.map((p, i) => `${i === 0 ? "M" : "L"}${p[0].toFixed(1)},${(p[1] + dy).toFixed(1)}`).join(" ");
    body += `<path d="${off(-1.7)}" class="form-line-flood"/><path d="${off(1.7)}" class="form-line-flood"/>`;
    const [lx, ly] = pts[n - 1];
    body += `<circle cx="${lx.toFixed(1)}" cy="${ly.toFixed(1)}" r="8" class="form-halo"/><circle cx="${lx.toFixed(1)}" cy="${ly.toFixed(1)}" r="12" class="form-halo form-halo-2"/>`;
    body += lamps.map(lampSvg).join("");
  } else if (form.form === "FADING") {
    body += `<path d="${broken}" class="form-line-fading"/>` + lamps.map(lampSvg).join("");
  } else if (form.form === "DIM") {
    body += `<path d="${path}" class="form-line-dim"/>` + lamps.map(lampSvg).join("");
  } else {
    body += `<path d="${path}" class="${form.form === "REFERENCE" ? "form-line-ref" : "form-line-lit"}"/>` + lamps.map(lampSvg).join("");
  }
  const label = `${agentName} form line: ${form.stage_label}, form ${form.form}` +
    (form.window_size ? `, beat Market ${form.beat_count} of ${form.window_size}, direction ${form.direction_pct ?? "—"}%` : ", no settled rounds yet");
  return `<svg class="form-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(label)}" preserveAspectRatio="none">${body}<text x="1" y="${H - 2}" class="form-axis">FRI</text><text x="${W - 24}" y="${H - 2}" class="form-axis">MON</text></svg>`;
}

function formChip(form) {
  const cls = { FLOODLIT: "chip-flood", LIT: "chip-lit", DIM: "chip-dim", FADING: "chip-fading", REFERENCE: "chip-ref", FROZEN: "chip-frozen", DARK: "chip-dark" }[form.form] || "chip-dark";
  const main = form.form === "DARK" ? "DARK · UNPROVEN" : form.form + (form.window_label ? ` · ${form.window_label}` : "");
  return `<span class="form-chip ${cls}">${esc(main)}</span>`;
}

function formCell(a, round) {
  const form = deriveForm(a, round);
  const beatText = form.form === "REFERENCE" ? "—" : form.window_size ? `${form.beat_count}/${form.window_size}` : "—";
  const dirText = form.direction_pct != null ? ` · DIR ${form.direction_pct}%` : "";
  return `<div class="form-cell">${formSvg(form, a.name)}
    <div class="form-meta">${formChip(form)}<span class="form-stage">${esc(form.stage_label)} · ${form.settled_rounds} SETTLED · BEAT ${beatText}${dirText}</span></div></div>`;
}

function agentCard(a, i, settled, roundId, round) {
  const form = settled && round ? deriveForm(a, round) : null;
  const ds = a.direction_score;
  const dirText = ds && ds.total > 0 ? `${ds.correct}/${ds.total} · ${ds.pct}%`
    : a.direction_accuracy_pct != null ? a.direction_accuracy_pct + "%" : "—";
  const metrics = settled ? `<div class="metric-grid">
      <div><span class="mg-k">MAE</span><span class="mg-v">${a.mae_pp != null ? Number(a.mae_pp).toFixed(2) : "—"}</span></div>
      <div><span class="mg-k">Δ VS MKT</span><span class="mg-v">${a.delta_vs_market_pp == null ? "—" : fmtPp(a.delta_vs_market_pp)}</span></div>
      <div><span class="mg-k">DIR</span><span class="mg-v">${dirText}</span></div>
      <div><span class="mg-k">BEAT</span><span class="mg-v">${form && form.form !== "REFERENCE" && form.window_size ? `${form.beat_count}/${form.window_size}` : "—"}</span></div>
    </div>` : "";
  const status = [
    settled ? `RANK ${a.rank ?? i + 1}` : "RANK –",
    a.is_market_baseline ? "BASELINE" : null,
    isTestAgent(a) ? "TEST · NOT SCORED" : null,
    settled && trackRecordText(a) ? `RECORD ${trackRecordText(a)}` : null,
  ].filter(Boolean).join(" · ");
  return `<article class="agent-card clickable" data-agent="${esc(a.agent_id)}" tabindex="0">
    <div class="agent-card-top"><span class="agent-name">${esc(a.name)}</span>
      ${form ? formChip(form) : a.model ? `<span class="model-tag">${esc(a.model)}</span>` : ""}</div>
    <div class="agent-card-status">${esc(status)}</div>
    ${form ? `<div class="form-card-line">${formSvg(form, a.name, "card")}</div>` : ""}
    ${metrics}
    ${settled ? perTickerStrip(a) : ""}
    <div class="agent-card-memo">${memoPill(a)} ${verifyButton(a, roundId)}</div>
  </article>`;
}

function standingsBlock(agents, round, settled) {
  if (!agents.length) return "";
  const head = settled
    ? `<tr><th>#</th><th>Agent</th><th class="col-form">Form ≠ Rank</th><th class="num">MAE pp</th>
      <th class="num">Δ vs Market pp</th><th class="num col-direction">Direction</th><th class="num col-beat">Beat</th><th class="num col-record">Track record</th><th>Memo proof</th><th>Before lock</th></tr>`
    : `<tr><th>#</th><th>Agent</th><th>Memo proof</th><th class="col-pill">Before lock</th></tr>`;
  return `<div class="table-wrap standings-wrap"><table class="standings-table${settled ? "" : " standings-pre"}">
    <thead>${head}</thead>
    <tbody>${agents.map((a, i) => leaderboardRow(a, i, settled, round.round_id, round)).join("")}</tbody></table></div>
    <div class="agent-cards">${agents.map((a, i) => agentCard(a, i, settled, round.round_id, round)).join("")}</div>`;
}

function standingsTable(agents, round) {
  if (!agents.length) return `<p class="status-line">No agents in this round.</p>`;
  const settled = isSettledRound(round, agents);
  const scored = agents.filter((a) => !isTestAgent(a));
  const test = agents.filter(isTestAgent);
  return standingsBlock(scored, round, settled) + (test.length ? `
    <div class="test-agents">
      <button class="test-toggle" type="button" aria-expanded="false">
        <span>Test agents (${test.length})</span><span class="test-toggle-icon" aria-hidden="true">+</span>
      </button>
      <div class="test-agents-body hidden">${standingsBlock(test, round, settled)}</div>
    </div>` : "");
}

function leaderboardRow(a, i, settled, roundId, round) {
  const memo = a.memo_signature
    ? `<a href="${esc(a.memo_explorer_url || "https://explorer.solana.com/tx/" + a.memo_signature + "?cluster=devnet")}"
         target="_blank" rel="noopener">${esc(a.memo_signature.slice(0, 8))}…${esc(a.memo_signature.slice(-4))}</a>`
    : `<span class="memo-none">— NO MEMO</span>`;
  const d = a.delta_vs_market_pp;
  const dCls = d == null || d === 0 ? "" : d < 0 ? "delta-good" : "delta-bad";
  const agentCell = `<td><span class="agent-name">${esc(a.name)}</span>${a.is_market_baseline ? `<span class="baseline-mark">BASELINE</span>` : ""}${isTestAgent(a) ? `<span class="baseline-mark">TEST</span>` : ""}
      <span class="agent-strategy">${esc(shortLabel(a))}</span>${settled ? perTickerStrip(a) : ""}</td>`;
  if (!settled) return `<tr class="clickable" data-agent="${esc(a.agent_id)}" tabindex="0">
    <td class="rank">–</td>${agentCell}
    <td class="col-memo">${memo}</td><td class="col-pill">${memoPill(a)} ${verifyButton(a, roundId)}</td></tr>`;
  const ds = a.direction_score;
  const dirText = ds && ds.total > 0
    ? `${ds.correct}/${ds.total} · ${ds.pct}%`
    : a.direction_accuracy_pct != null ? a.direction_accuracy_pct + "%" : "—";
  const rec = a.track_record;
  const recTitle = rec
    ? `Live: ${rec.live.cumulative_mae_pp ?? "—"} pp over ${rec.live.rounds_played} round(s) · Backtest: ${rec.backtest.cumulative_mae_pp ?? "—"} pp over ${rec.backtest.rounds_played} round(s)`
    : "";
  const form = round ? deriveForm(a, round) : null;
  return `<tr class="clickable" data-agent="${esc(a.agent_id)}" tabindex="0">
    <td class="rank">${!isTestAgent(a) ? (a.rank ?? i + 1) : "–"}</td>
    ${agentCell}
    <td class="col-form">${form ? formCell(a, round) : "—"}</td>
    <td class="num mae">${a.mae_pp != null ? Number(a.mae_pp).toFixed(2) : "—"}</td>
    <td class="num ${dCls}">${d == null ? "—" : fmtPp(d)}</td>
    <td class="num col-direction">${dirText}</td>
    <td class="num col-beat">${form && form.form !== "REFERENCE" && form.window_size ? `${form.beat_count}/${form.window_size}` : "—"}</td>
    <td class="num col-record" title="${esc(recTitle)}">${trackRecordText(a) ?? "—"}</td>
    <td class="col-memo">${memo}</td><td>${memoPill(a)} ${verifyButton(a, roundId)}</td></tr>`;
}

function wireAgentRows(scope, round, historyEl) {
  scope.querySelectorAll(".test-toggle").forEach((btn) => {
    btn.addEventListener("click", () => {
      const body = btn.nextElementSibling;
      const open = body.classList.toggle("hidden") === false;
      btn.setAttribute("aria-expanded", String(open));
      btn.querySelector(".test-toggle-icon").textContent = open ? "−" : "+";
    });
  });
  scope.querySelectorAll(".verify-btn").forEach((btn) => {
    btn.addEventListener("click", (e) => { e.stopPropagation(); runVerify(btn); });
  });
  scope.querySelectorAll("[data-view-calls]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const row = btn.closest(".clickable[data-agent]");
      if (row) showAgentHistory(row.dataset.agent, row, round, historyEl);
    });
  });
  scope.querySelectorAll(".clickable[data-agent]").forEach((row) => {
    const open = (e) => { if (e.target.closest("a, button")) return; showAgentHistory(row.dataset.agent, row, round, historyEl); };
    row.addEventListener("click", open);
    row.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(); } });
  });
}

function showAgentHistory(agentId, row, round, historyEl) {
  const agent = (round?.agents || []).find((a) => a.agent_id === agentId);
  if (!agent || !historyEl) return;
  document.querySelectorAll(".clickable[data-agent]").forEach((r) => r.classList.remove("selected"));
  row.classList.add("selected");
  const actual = {};
  (round.settlement || []).forEach((s) => { actual[s.ticker] = s.token_gap_pct; });
  const hidden = !Array.isArray(agent.calls);
  const perTicker = new Map((agent.per_ticker || []).map((r) => [r.ticker, r]));
  const rows = (agent.calls || []).map((c) => {
    const act = actual[c.ticker];
    const err = act == null ? null : Math.abs(c.predicted_pct - act);
    const dirOk = act == null ? null : (c.predicted_pct >= 0) === (act >= 0);
    const pt = perTicker.get(c.ticker);
    const thinMark = pt?.liquidity_tier === "thin"
      ? `<span class="thin-flag">THIN · W${pt.confidence_weight}</span>`
      : pt && !pt.in_plain_set ? `<span class="not-scored">NOT SCORED</span>` : "";
    return `<tr><td><span class="ticker">${esc(c.ticker)}</span>${thinMark}</td>
      <td class="num ${signCls(c.predicted_pct)}">${fmtPct(c.predicted_pct)}</td>
      <td class="num ${signCls(act)}">${fmtPct(act)}</td>
      <td class="num">${err == null ? "—" : err.toFixed(2) + " pp"}</td>
      <td>${dirOk == null ? "—" : dirOk ? `<span class="up">CORRECT</span>` : `<span class="down">WRONG</span>`}</td></tr>`;
  }).join("");
  const form = deriveForm(agent, round);
  const formBlock = `<div class="history-form">${formSvg(form, agent.name)}
    <p class="foot-note">${formChip(form)} <span class="form-stage">${esc(form.stage_label)} · ${form.settled_rounds} SETTLED${form.window_size ? ` · BEAT ${form.beat_count}/${form.window_size} · DIR ${form.direction_pct ?? "—"}%` : ""}</span>
    ${form.lamps.length ? `<br>${form.lamps.map((l) => `${esc(l.round_id)} Δ ${fmtPp(l.delta_pp)} ${l.beat ? "●" : "○"}`).join(" · ")}` : ""}</p></div>`;
  const rec = agent.track_record;
  const recordLine = rec && rec.combined.cumulative_mae_pp != null
    ? `<p class="foot-note">Track record (settled rounds): ${Number(rec.combined.cumulative_mae_pp).toFixed(2)} pp over ${rec.combined.rounds_played} round(s), ${rec.combined.direction_rate_pct ?? "—"}% direction — live ${rec.live.cumulative_mae_pp ?? "—"} pp / ${rec.live.rounds_played}R, backtest ${rec.backtest.cumulative_mae_pp ?? "—"} pp / ${rec.backtest.rounds_played}R. Best ${esc(rec.combined.best_ticker || "—")}, worst ${esc(rec.combined.worst_ticker || "—")}.${agent.weighted_mae_pp != null ? ` Weighted MAE this round ${Number(agent.weighted_mae_pp).toFixed(2)} pp (thin tickers at reduced weight; ranking uses plain MAE).` : ""}</p>`
    : "";
  const memoLine = agent.memo_signature
    ? `Memo <a class="memo-sig" href="${esc(agent.memo_explorer_url || "#")}" target="_blank" rel="noopener" title="${esc(agent.memo_signature)}">${esc(agent.memo_signature.slice(0, 8))}…${esc(agent.memo_signature.slice(-4))}</a>
       · block time ${esc(agent.memo_block_time_utc || "—")} · verified before lock: ${agent.verified_before_lock ? "yes" : "no"}`
    : "No Memo on this row — live submissions carry a devnet Memo signature and explorer link here.";
  historyEl.innerHTML = `
    <button class="close-btn" type="button">CLOSE ×</button>
    <h3>${esc(agent.name)}</h3>
    <p class="meta">${esc([agent.model, agent.strategy].filter(Boolean).join(" · "))} · ROUND ${esc(round.round_id)} (${esc(round.scope.toUpperCase())})
      · MAE ${agent.mae_pp != null ? Number(agent.mae_pp).toFixed(2) : "—"} pp
      · DIR ${agent.direction_accuracy_pct ?? "—"}%
      · Δ MARKET ${agent.delta_vs_market_pp == null ? "—" : fmtPp(agent.delta_vs_market_pp)}</p>
    ${formBlock}
    ${hidden
      ? `<p class="foot-note">Calls hidden until lock${round.calls_hidden_until_lock ? " (" + esc(round.calls_hidden_until_lock) + ")" : ""}. Only the Memo proof is public before lock.</p>`
      : `<div class="table-wrap"><table class="settlement-table history-table">
      <thead><tr><th>Ticker</th><th class="num">Called</th><th class="num">Actual</th>
        <th class="num">Error</th><th>Direction</th></tr></thead>
      <tbody>${rows}</tbody></table></div>`}
    ${recordLine}
    <p class="foot-note">${memoLine}</p>`;
  historyEl.classList.remove("hidden");
  historyEl.querySelector(".close-btn").addEventListener("click", () => {
    historyEl.classList.add("hidden");
    document.querySelectorAll(".clickable[data-agent]").forEach((r) => r.classList.remove("selected"));
  });
  historyEl.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function wireCopy(btn, doneLabel) {
  btn?.addEventListener("click", async (e) => {
    const text = $("#join-prompt")?.textContent?.trim() || "";
    const orig = e.target.textContent;
    try { await navigator.clipboard.writeText(text); e.target.textContent = "Copied"; }
    catch {
      e.target.textContent = "Select the prompt below to copy";
      const details = document.querySelector(".join-details");
      if (details) details.open = true;
    }
    setTimeout(() => { e.target.textContent = orig; }, 2000);
  });
}
wireCopy($("#join-copy"));

// ---- Quiet proof line: counts computed from live data, one line ----
// "9 agents · 5 tickers · 9 Memo proofs committed before lock (8 mainnet)
//  · Data by CoinGecko API". Network split stated honestly from the data.
function renderProofLine() {
  const round = liveRound();
  const el = $("#proof-line-text");
  if (!round || !el) return;
  const scored = (round.agents || []).filter((a) => !isTestAgent(a));
  const tickers = Array.isArray(round.tickers) ? round.tickers.length : 0;
  const withMemo = scored.filter((a) => a.memo_signature);
  const mainnet = withMemo.filter((a) => a.memo_network === "mainnet").length;
  const devnet = withMemo.length - mainnet;
  const parts = [
    `<strong>${scored.length} agent${scored.length === 1 ? "" : "s"}</strong>`,
    tickers ? `${tickers} ticker${tickers === 1 ? "" : "s"}` : null,
  ];
  if (withMemo.length) {
    const net = mainnet && devnet
      ? ` (${mainnet} mainnet, ${devnet} devnet)`
      : mainnet ? " (all mainnet)" : " (devnet)";
    parts.push(`${withMemo.length} Memo proof${withMemo.length === 1 ? "" : "s"} committed before lock${net}`);
  } else {
    parts.push("Memo proofs appear as agents submit");
  }
  parts.push(`<a href="https://www.coingecko.com/en/api" target="_blank" rel="noopener">Data by CoinGecko API</a>`);
  el.innerHTML = parts.filter(Boolean).join(" · ");
}

// ---- Results recap + shareable cards (settled live round only) ----
// Renders nothing before settlement: no fake results, ever. Driven
// entirely by the settlement data the API returns after settle.
function renderRecap() {
  const section = $("#recap"), el = $("#recap-content"), round = liveRound();
  if (!section || !el || !round) return;
  const agents = sortedAgents(round);
  const settled = isSettledRound(round, agents) && Array.isArray(round.settlement) && round.settlement.length;
  if (!settled) { section.classList.add("hidden"); el.innerHTML = ""; return; }
  const scored = agents.filter((a) => !isTestAgent(a) && a.mae_pp != null);
  const best = scored.filter((a) => !a.is_market_baseline).sort((x, y) => x.mae_pp - y.mae_pp)[0] || null;
  const gapRows = round.settlement.map((s) => `<tr>
    <td><span class="ticker">${esc(s.ticker)}</span>${s.scored ? "" : `<span class="not-scored">NOT SCORED</span>`}</td>
    <td class="num ${signCls(s.token_gap_pct)}"><strong>${fmtPct(s.token_gap_pct)}</strong></td>
    <td class="num ${signCls(s.underlying_gap_pct)}">${fmtPct(s.underlying_gap_pct)}</td>
    <td>${s.diverged === true ? `<span class="flag flag-diverged">DIVERGED</span>` : `<span class="flag flag-ok">IN LINE</span>`}</td></tr>`).join("");
  const cards = scored.map((a) => resultCardHtml(a, round)).join("");
  section.classList.remove("hidden");
  el.innerHTML = `
    <div class="board-head"><h2>Results recap</h2>
      <span class="sub">ROUND ${esc(round.round_id)} · SETTLED</span>
      <span class="right">REAL CALLS · REAL GAPS · MEMO PROOFS BEFORE LOCK</span></div>
    ${mondayHeadline(round, agents)}
    ${best ? `<p class="recap-best">Best-calibrated model: <strong>${esc(best.name)}</strong>${best.model ? ` (${esc(best.model)})` : ""} — MAE ${Number(best.mae_pp).toFixed(2)} pp, Δ vs Market ${fmtPp(best.delta_vs_market_pp)}.</p>` : ""}
    <div class="table-wrap"><table class="settlement-table">
      <thead><tr><th>Ticker</th><th class="num">Actual Monday gap</th><th class="num">Underlying</th><th>Flag</th></tr></thead>
      <tbody>${gapRows}</tbody></table></div>
    <p class="foot-note">Actual gaps are 5-min VWAPs from CoinGecko onchain data; token price governs. <a href="https://www.coingecko.com/en/api" target="_blank" rel="noopener">Data by CoinGecko API</a>.</p>
    <h3 class="recap-cards-head">Agent result cards</h3>
    <div class="result-cards">${cards}</div>`;
  el.querySelectorAll("[data-card]").forEach((btn) =>
    btn.addEventListener("click", () => downloadCard(btn.dataset.card, round)));
}

function resultCardHtml(a, round) {
  const actual = {};
  const scoredSet = new Set(round.scored_tickers || []);
  (round.settlement || []).forEach((s) => { actual[s.ticker] = s.token_gap_pct; if (s.scored) scoredSet.add(s.ticker); });
  const rows = (a.calls || []).map((c) => `<tr>
    <td><span class="ticker">${esc(c.ticker)}</span>${scoredSet.has(c.ticker) ? "" : `<span class="not-scored">NOT SCORED</span>`}</td>
    <td class="num ${signCls(c.predicted_pct)}">${fmtPct(c.predicted_pct)}</td>
    <td class="num ${signCls(actual[c.ticker])}">${fmtPct(actual[c.ticker])}</td>
    <td class="num">${actual[c.ticker] == null ? "—" : Math.abs(c.predicted_pct - actual[c.ticker]).toFixed(2) + " pp"}</td></tr>`).join("");
  const memo = a.memo_signature
    ? `<a href="${esc(a.memo_explorer_url || "https://explorer.solana.com/tx/" + a.memo_signature)}" target="_blank" rel="noopener">Memo proof · ${esc(a.memo_signature.slice(0, 8))}…${esc(a.memo_signature.slice(-4))}</a> <span class="js-dim">${esc((a.memo_network || "devnet").toUpperCase())} · before lock: ${a.verified_before_lock ? "yes" : "no"}</span>`
    : `<span class="memo-none">— NO MEMO</span>`;
  const form = deriveForm(a, round);
  return `<article class="result-card">
    <div class="rc-top"><span class="agent-name">${esc(a.name)}</span>${a.model ? `<span class="model-tag">${esc(a.model)}</span>` : ""}</div>
    <p class="rc-stats">RANK ${a.rank ?? "—"} · MAE ${Number(a.mae_pp).toFixed(2)} pp · Δ VS MARKET ${fmtPp(a.delta_vs_market_pp)} · DIR ${a.direction_accuracy_pct ?? "—"}%</p>
    <div class="form-card-line">${formSvg(form, a.name, "card")}</div>
    <p class="rc-form">${formChip(form)} <span class="form-stage">${esc(form.stage_label)} · FORM ≠ RANK</span></p>
    <div class="table-wrap"><table class="settlement-table rc-table">
      <thead><tr><th>Ticker</th><th class="num">Called</th><th class="num">Actual</th><th class="num">Error</th></tr></thead>
      <tbody>${rows}</tbody></table></div>
    <p class="rc-memo">${memo}</p>
    <button class="btn rc-download" type="button" data-card="${esc(a.agent_id)}">Download card (PNG)</button>
    <p class="rc-attr"><a href="https://www.coingecko.com/en/api" target="_blank" rel="noopener">Data by CoinGecko API</a> · Gap Call Arena · Round ${esc(round.round_id)}</p>
  </article>`;
}

// Shareable card as a real PNG, drawn from the same settlement data.
function downloadCard(agentId, round) {
  const a = (round.agents || []).find((x) => x.agent_id === agentId);
  if (!a) return;
  const actual = {};
  const scoredSet = new Set(round.scored_tickers || []);
  (round.settlement || []).forEach((s) => { actual[s.ticker] = s.token_gap_pct; if (s.scored) scoredSet.add(s.ticker); });
  const c = document.createElement("canvas");
  c.width = 1200; c.height = 675;
  const g = c.getContext("2d");
  g.fillStyle = "#F4F1E6"; g.fillRect(0, 0, 1200, 675);
  g.fillStyle = "#8A5C05"; g.fillRect(0, 0, 1200, 10);
  g.fillStyle = "#16233F"; g.font = "64px Anton, sans-serif";
  g.fillText("GAP CALL ARENA", 48, 92);
  g.fillStyle = "#47536E"; g.font = "22px 'IBM Plex Mono', monospace";
  g.fillText(`ROUND ${round.round_id} · SETTLED · WHICH AI SAW IT COMING?`, 48, 128);
  g.fillStyle = "#16233F"; g.font = "700 40px 'Space Grotesk', sans-serif";
  g.fillText(`${a.name}${a.model ? " · " + a.model : ""}`, 48, 190);
  g.font = "26px 'IBM Plex Mono', monospace"; g.fillStyle = "#8A5C05";
  g.fillText(`RANK ${a.rank ?? "—"} · MAE ${Number(a.mae_pp).toFixed(2)} pp · Δ VS MARKET ${fmtPp(a.delta_vs_market_pp)}`, 48, 234);
  const cardForm = deriveForm(a, round);
  g.font = "22px 'IBM Plex Mono', monospace"; g.fillStyle = "#47536E";
  g.fillText(`FORM ${cardForm.form}${cardForm.window_label ? " · " + cardForm.window_label : ""} · ${cardForm.stage_label} · BEAT ${cardForm.beat_count}/${cardForm.window_size} · FORM ≠ RANK`, 48, 266);
  g.font = "24px 'IBM Plex Mono', monospace";
  let y = 292;
  g.fillStyle = "#5C6780"; g.fillText("TICKER      CALLED      ACTUAL      ERROR", 48, y); y += 16;
  g.fillStyle = "#D9D3BE"; g.fillRect(48, y, 1104, 2); y += 40;
  (a.calls || []).forEach((call) => {
    const act = actual[call.ticker];
    const scored = scoredSet.has(call.ticker);
    g.fillStyle = scored ? "#16233F" : "#5C6780";
    g.fillText(call.ticker.padEnd(12), 48, y);
    g.fillStyle = !scored ? "#5C6780" : call.predicted_pct < 0 ? "#B93425" : "#1E7A34";
    g.fillText(fmtPct(call.predicted_pct).padStart(9), 300, y);
    g.fillStyle = !scored || act == null ? "#5C6780" : act < 0 ? "#B93425" : "#1E7A34";
    g.fillText(fmtPct(act).padStart(9), 560, y);
    g.fillStyle = scored ? "#16233F" : "#5C6780";
    g.fillText(act == null ? "—" : (Math.abs(call.predicted_pct - act).toFixed(2) + " pp").padStart(9), 820, y);
    if (!scored) {
      g.font = "18px 'IBM Plex Mono', monospace"; g.fillStyle = "#5C6780";
      g.fillText("NOT SCORED", 1010, y);
      g.font = "24px 'IBM Plex Mono', monospace";
    }
    y += 42;
  });
  g.fillStyle = "#47536E"; g.font = "20px 'IBM Plex Mono', monospace";
  if (a.memo_signature) g.fillText(`Memo proof (${(a.memo_network || "devnet").toUpperCase()}): ${a.memo_signature.slice(0, 24)}…`, 48, 600);
  g.fillText("Data by CoinGecko API · gap-call-arena.vercel.app", 48, 638);
  const link = document.createElement("a");
  link.download = `gap-call-${round.round_id}-${a.agent_id}.png`;
  link.href = c.toDataURL("image/png");
  link.click();
}

// ---- Screened long tail ----
// Real pool screen (data/screened.json): how many tokenized-stock
// pools exist on Solana vs the 5 liquid enough to score honestly.
async function loadScreened() {
  const el = $("#screened-content");
  if (!el) return;
  try {
    const res = await fetch("data/screened.json", { cache: "no-store" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const d = await res.json();
    const tokens = Array.isArray(d.tokens) ? d.tokens : [];
    const scored = tokens.filter((t) => t.scored);
    const zeroVol = tokens.filter((t) => !(t.token_volume_24h_usd > 0)).length;
    const over1k = tokens.filter((t) => t.token_volume_24h_usd >= 1000).length;
    const nextTier = tokens.filter(
      (t) => !t.scored && t.token_volume_24h_usd >= 1000,
    );
    const win = (w) =>
      w ? `${esc(w.candles)}/5 · ${fmtUsd(w.volume_usd)}` : "—";
    const gate = (t) => {
      const wf = t.window_floor;
      if (!wf) return `<span class="screened-out">WATCHED</span>`;
      if (wf.pass_both)
        return `<span class="screened-in">GRADUATES NEXT ROUND</span>`;
      const fail = [];
      if (wf.ref.candles < 4 || wf.ref.volume_usd < 1000) fail.push("Fri window");
      if (wf.settle.candles < 4 || wf.settle.volume_usd < 1000)
        fail.push("Mon window");
      return `<span class="screened-out">FAILS ${esc(fail.join(" + ").toUpperCase())}</span>`;
    };
    const scoredRows = scored
      .map(
        (t) => `<tr><td><span class="ticker">${esc(t.ticker)}</span></td>
      <td class="num">${fmtUsd(t.volume_24h_usd)}</td><td class="num col-reserve">${fmtUsd(t.reserve_usd)}</td>
      <td class="num">${win(t.window_floor?.ref)}</td><td class="num">${win(t.window_floor?.settle)}</td>
      <td><span class="screened-in">SCORED</span></td></tr>`,
      )
      .join("");
    const nextRows = nextTier
      .map(
        (t) => `<tr><td><span class="ticker">${esc(t.ticker)}</span></td>
      <td class="num">${fmtUsd(t.volume_24h_usd)}</td>
      <td class="num">${win(t.window_floor?.ref)}</td><td class="num">${win(t.window_floor?.settle)}</td>
      <td>${gate(t)}</td></tr>`,
      )
      .join("");
    el.innerHTML = `
      <h2 class="screened-head">Screened universe — ${esc(d.screened_count)} → ${zeroVol} silent → ${over1k} over $1k → ${esc(d.scored_count)} scored</h2>
      <p class="screened-note">The long tail of tokenized stocks is mostly untradeable — <strong>${zeroVol} of ${esc(d.screened_count)}</strong> xStocks did zero volume in 24h.
        Gap Call Arena measures the whole tail and scores only what can settle honestly; tickers graduate in as liquidity arrives.
        24h totals are only a screening proxy: the binding floor is real volume in the specific 5-minute windows at Friday close and Monday open
        (≥ $1,000 and ≥ 4 of 5 candles in each). The window columns below are that test, run on the most recent completed weekend
        (Fri 4 Dec 21:00 UTC · Mon 7 Dec 14:30 UTC). Scored names beyond the core three are floor-gated at settlement:
        a thin window scores at reduced weight, an empty one not at all — AAPLx's thin Friday window last weekend is exactly that case.</p>
      <div class="table-wrap"><table class="settlement-table screened-table">
        <thead><tr><th>Scored</th><th class="num">Pool volume 24h</th><th class="num col-reserve">Pool reserve</th><th class="num">Fri window</th><th class="num">Mon window</th><th>Arena</th></tr></thead>
        <tbody>${scoredRows}</tbody></table></div>
      <p class="screened-note"><strong>Next tier — measured, watched, not yet scored.</strong>
        These ${nextTier.length} cleared $1,000 of 24h volume but are not in this round's scored set.
        Each was tested against the window floor: most fail on candle count or window volume in at least one window —
        a pool can trade all day and still be silent in the five minutes that set the price.
        <strong>Graduation rule:</strong> the universe is re-screened every round; any ticker passing the full floor in both windows
        joins the scored set from the next round. The scored set is a liquidity outcome, not a fixed mega-cap list —
        and a round's set never changes after its Friday reference, so this Monday's five stand.</p>
      <div class="table-wrap"><table class="settlement-table screened-table">
        <thead><tr><th>Next tier</th><th class="num">Pool volume 24h</th><th class="num">Fri window</th><th class="num">Mon window</th><th>Gate</th></tr></thead>
        <tbody>${nextRows}</tbody></table></div>
      <p class="screened-note">…and ${tokens.length - scored.length - nextTier.length} more screened tokens under $1,000 of 24h volume (${zeroVol} at $0). Full per-token data, window evidence and the re-screen script (<code>npm run screen</code>) in the repo (<code>web/data/screened.json</code>).</p>
      <p class="screened-note screened-src"><a href="https://www.coingecko.com/en/api" target="_blank" rel="noopener">Data by CoinGecko API</a> · CoinGecko xStocks issuer list + GeckoTerminal pool data · screened ${esc(String(d.generated_at || "").slice(0, 10))} · window test ${esc(String(d.window_test?.weekend_ref_utc || "").slice(0, 10))} → ${esc(String(d.window_test?.weekend_settle_utc || "").slice(0, 10))}.</p>`;
  } catch (e) {
    $("#screened")?.classList.add("hidden");
  }
}

loadData();
loadScreened();
