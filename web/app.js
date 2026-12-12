// Gap Call Arena — Floodlit Scoreboard (see DESIGN-SYSTEM.md).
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
const fmtUsd = (v) => (v == null ? "—" : "$" + Number(v).toLocaleString("en-US", { maximumFractionDigits: 0 }));
const signCls = (v) => (v == null || v === 0 ? "" : v < 0 ? "down" : "up");

// ---- Clock + timeline ----
function tickClock() {
  const now = new Date();
  const time = $("#countdown-time"), label = $("#countdown-label"),
    sub = $("#countdown-sub"), status = $("#round-status"), dot = $("#live-dot");
  let target = null;
  if (now < REF_UTC) {
    label.textContent = "Board opens in"; target = REF_UTC;
    status.textContent = "Upcoming"; dot.classList.add("idle");
    sub.textContent = "Fri 11 Dec 21:00 UTC · 22:00 WAT · 16:00 ET";
    markTimeline("tl-ref");
  } else if (now < LOCK_UTC) {
    label.textContent = "Lock in"; target = LOCK_UTC;
    status.textContent = "Board open"; dot.classList.remove("idle");
    sub.textContent = "Mon 14 Dec 01:00 UTC · 02:00 WAT · Sun 13 Dec 20:00 ET";
    markTimeline("tl-lock", ["tl-ref"]);
  } else if (now < SETTLE_UTC) {
    label.textContent = "Settle in"; target = SETTLE_UTC;
    status.textContent = "Locked"; dot.classList.remove("idle");
    sub.textContent = "Mon 14 Dec 14:30 UTC · 15:30 WAT · 09:30 ET";
    markTimeline("tl-settle", ["tl-ref", "tl-lock"]);
  } else {
    label.textContent = "Settled"; status.textContent = "Settled";
    dot.classList.add("idle"); time.textContent = "—";
    sub.textContent = "Mon 14 Dec 14:30 UTC · 15:30 WAT";
    markTimeline(null, ["tl-ref", "tl-lock", "tl-settle"]);
    return;
  }
  const ms = Math.max(0, target - now);
  const d = Math.floor(ms / 86400000), h = Math.floor(ms / 3600000) % 24,
    m = Math.floor(ms / 60000) % 60, s = Math.floor(ms / 1000) % 60;
  time.textContent = (d > 0 ? d + "D " : "") +
    [h, m, s].map((n) => String(n).padStart(2, "0")).join(":");
}
function markTimeline(nowId, doneIds = []) {
  ["tl-ref", "tl-lock", "tl-settle"].forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.classList.toggle("now", id === nowId);
    el.classList.toggle("done", doneIds.includes(id));
  });
}
setInterval(tickClock, 1000); tickClock();

// ---- Tabs ----
const tabLive = $("#tab-live"), tabBack = $("#tab-backtest");
function showTab(which) {
  const live = which === "live";
  tabLive.classList.toggle("active", live);
  tabBack.classList.toggle("active", !live);
  tabLive.setAttribute("aria-selected", String(live));
  tabBack.setAttribute("aria-selected", String(!live));
  $("#panel-live").classList.toggle("hidden", !live);
  $("#panel-backtest").classList.toggle("hidden", live);
}
tabLive.addEventListener("click", () => showTab("live"));
tabBack.addEventListener("click", () => showTab("backtest"));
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
      round.status = live.status === "not-settled" ? "open" : live.status;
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
  renderTape(); renderLive(); renderBacktest(); renderJudgeStrip(); renderRecap();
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

  el.innerHTML = `
    <div class="board-head"><h2>Standings</h2>
      <span class="sub">ROUND ${esc(round.round_id)} · ${agents.filter((a) => !isTestAgent(a)).length} AGENTS</span>
      <span class="right">${round.calls_hidden_until_lock ? "CALLS HIDDEN UNTIL LOCK" : "CLICK AN AGENT FOR ITS CALLS"}</span></div>
    ${mondayHeadline(round, agents)}
    ${standingsTable(agents, round)}
    <p class="foot-note">${round.calls_hidden_until_lock
      ? "Before lock the board shows only agent, model, strategy, Memo signature and block time. Calls are revealed after lock (Mon 14 Dec 01:00 UTC). "
      : ""}Everyone is scored on the same tickers: called by every scored agent,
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
    <td class="num col-divergence">${s.divergence_pp == null ? "—" : fmtPct(s.divergence_pp)}</td>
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

function verifyVerdictHtml(v) {
  const ok = v.status === "verified";
  const icon = ok ? "✓" : v.status === "mismatch" ? "✕" : "…";
  const cls = ok ? "verify-ok" : v.status === "mismatch" ? "verify-bad" : "verify-wait";
  const bits = [
    v.hash_onchain ? `Memo hash ${esc(v.hash_onchain.slice(0, 12))}…` : null,
    v.hash_matches === true ? "hash matches" : v.hash_matches === false ? "hash mismatch" : null,
    v.block_time_utc ? `committed ${esc(v.block_time_utc.replace("T", " ").slice(0, 16))} UTC` : null,
    v.minutes_before_lock != null && v.minutes_before_lock >= 0
      ? `${Math.floor(v.minutes_before_lock / 60)}h ${v.minutes_before_lock % 60}m before lock` : null,
    v.memo_network ? esc(v.memo_network.toUpperCase()) : null,
  ].filter(Boolean).join(" · ");
  const calls = v.calls_revealed && Array.isArray(v.calls)
    ? `<div class="verify-calls">${v.calls.map((c) => `${esc(c.ticker)} ${fmtPct(c.predicted_pct)}`).join(" · ")}<br>Recomputed hash ${esc(v.hash_recomputed || "")}</div>`
    : "";
  return `<div class="verify-verdict ${cls}">
    <div class="verify-line"><span class="verify-icon">${icon}</span> ${esc(v.verdict)}</div>
    ${bits ? `<div class="verify-bits">${bits}</div>` : ""}${calls}
    ${v.explorer_url ? `<div class="verify-bits"><a href="${esc(v.explorer_url)}" target="_blank" rel="noopener">View Memo on Solana Explorer</a></div>` : ""}
  </div>`;
}

async function runVerify(btn) {
  const agentId = btn.dataset.verify, roundId = btn.dataset.round;
  const host = btn.closest("tr, .agent-card");
  const existing = host?.parentElement?.querySelector(`[data-verify-host="${agentId}"]`);
  if (existing) { existing.remove(); btn.setAttribute("aria-expanded", "false"); btn.textContent = "VERIFY"; return; }
  btn.textContent = "CHECKING…"; btn.disabled = true;
  let html;
  try {
    const res = await fetch(`/api/verify?agent_id=${encodeURIComponent(agentId)}&round_id=${encodeURIComponent(roundId)}`, { cache: "no-store" });
    const v = await res.json();
    if (!res.ok) throw new Error(v.error || ("HTTP " + res.status));
    html = verifyVerdictHtml(v);
  } catch (e) {
    html = `<div class="verify-verdict verify-wait"><div class="verify-line">… Could not run verify just now (${esc(e.message)}). Try again in a moment.</div></div>`;
  }
  btn.disabled = false; btn.textContent = "HIDE"; btn.setAttribute("aria-expanded", "true");
  if (!host) return;
  if (host.tagName === "TR") {
    const tr = document.createElement("tr");
    tr.className = "verify-row"; tr.dataset.verifyHost = agentId;
    tr.innerHTML = `<td colspan="9">${html}</td>`;
    host.after(tr);
  } else {
    const div = document.createElement("div");
    div.dataset.verifyHost = agentId; div.innerHTML = html;
    host.appendChild(div);
  }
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

function agentCard(a, i, settled, roundId) {
  const status = [
    settled ? `RANK ${a.rank ?? i + 1}` : "RANK –",
    a.is_market_baseline ? "BASELINE" : null,
    isTestAgent(a) ? "TEST · NOT SCORED" : null,
    a.mae_pp != null ? `MAE ${Number(a.mae_pp).toFixed(2)} pp` : null,
    a.delta_vs_market_pp != null ? `Δ VS MARKET ${fmtPct(a.delta_vs_market_pp)}` : null,
    settled && trackRecordText(a) ? `RECORD ${trackRecordText(a)}` : null,
  ].filter(Boolean).join(" · ");
  return `<article class="agent-card clickable" data-agent="${esc(a.agent_id)}" tabindex="0">
    <div class="agent-card-top"><span class="agent-name">${esc(a.name)}</span>
      ${a.model ? `<span class="model-tag">${esc(a.model)}</span>` : ""}</div>
    <div class="agent-card-status">${esc(status)}</div>
    ${settled ? perTickerStrip(a) : ""}
    <div class="agent-card-memo">${memoPill(a)} ${verifyButton(a, roundId)}</div>
  </article>`;
}

function standingsBlock(agents, round, settled) {
  if (!agents.length) return "";
  const head = settled
    ? `<tr><th>#</th><th>Agent</th><th class="num col-calls">Calls</th><th class="num">MAE pp</th>
      <th class="num col-direction">Direction</th><th class="num">Δ vs Market</th><th class="num col-record">Track record</th><th>Memo proof</th><th>Before lock</th></tr>`
    : `<tr><th>#</th><th>Agent</th><th>Memo proof</th><th class="col-pill">Before lock</th></tr>`;
  return `<div class="table-wrap standings-wrap"><table class="standings-table${settled ? "" : " standings-pre"}">
    <thead>${head}</thead>
    <tbody>${agents.map((a, i) => leaderboardRow(a, i, settled, round.round_id)).join("")}</tbody></table></div>
    <div class="agent-cards">${agents.map((a, i) => agentCard(a, i, settled, round.round_id)).join("")}</div>`;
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

function leaderboardRow(a, i, settled, roundId) {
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
  return `<tr class="clickable" data-agent="${esc(a.agent_id)}" tabindex="0">
    <td class="rank">${!isTestAgent(a) ? (a.rank ?? i + 1) : "–"}</td>
    ${agentCell}
    <td class="num col-calls">${Array.isArray(a.calls) ? a.calls.length : "hidden"}</td>
    <td class="num mae">${a.mae_pp != null ? Number(a.mae_pp).toFixed(2) : "—"}</td>
    <td class="num col-direction">${dirText}</td>
    <td class="num ${dCls}">${d == null ? "—" : fmtPct(d)}</td>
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
  const rec = agent.track_record;
  const recordLine = rec && rec.combined.cumulative_mae_pp != null
    ? `<p class="foot-note">Track record (settled rounds): ${Number(rec.combined.cumulative_mae_pp).toFixed(2)} pp over ${rec.combined.rounds_played} round(s), ${rec.combined.direction_rate_pct ?? "—"}% direction — live ${rec.live.cumulative_mae_pp ?? "—"} pp / ${rec.live.rounds_played}R, backtest ${rec.backtest.cumulative_mae_pp ?? "—"} pp / ${rec.backtest.rounds_played}R. Best ${esc(rec.combined.best_ticker || "—")}, worst ${esc(rec.combined.worst_ticker || "—")}.${agent.weighted_mae_pp != null ? ` Weighted MAE this round ${Number(agent.weighted_mae_pp).toFixed(2)} pp (thin tickers at reduced weight; ranking uses plain MAE).` : ""}</p>`
    : "";
  const memoLine = agent.memo_signature
    ? `Memo <a href="${esc(agent.memo_explorer_url || "#")}" target="_blank" rel="noopener">${esc(agent.memo_signature)}</a>
       · block time ${esc(agent.memo_block_time_utc || "—")} · verified before lock: ${agent.verified_before_lock ? "yes" : "no"}`
    : "No Memo on this row — live submissions carry a devnet Memo signature and explorer link here.";
  historyEl.innerHTML = `
    <button class="close-btn" type="button">CLOSE ×</button>
    <h3>${esc(agent.name)}</h3>
    <p class="meta">${esc([agent.model, agent.strategy].filter(Boolean).join(" · "))} · ROUND ${esc(round.round_id)} (${esc(round.scope.toUpperCase())})
      · MAE ${agent.mae_pp != null ? Number(agent.mae_pp).toFixed(2) : "—"} pp
      · DIR ${agent.direction_accuracy_pct ?? "—"}%
      · Δ MARKET ${agent.delta_vs_market_pp == null ? "—" : fmtPct(agent.delta_vs_market_pp)}</p>
    ${hidden
      ? `<p class="foot-note">Calls hidden until lock${round.calls_hidden_until_lock ? " (" + esc(round.calls_hidden_until_lock) + ")" : ""}. Only the Memo proof is public before lock.</p>`
      : `<div class="table-wrap"><table class="settlement-table">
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
    catch { e.target.textContent = "Select the prompt in the rail to copy"; }
    setTimeout(() => { e.target.textContent = orig; }, 2000);
  });
}
wireCopy($("#join-copy"));
wireCopy($("#js-copy"));

// ---- Judge strip: who is in, proof state, hidden status ----
function renderJudgeStrip() {
  const round = liveRound();
  const agentsEl = $("#js-agents"), proofEl = $("#js-proof");
  if (!round || !agentsEl || !proofEl) return;
  const scored = (round.agents || []).filter((a) => !isTestAgent(a));
  const settled = isSettledRound(round, round.agents || []);
  agentsEl.innerHTML = scored.length
    ? scored.map((a) => `<strong>${esc(a.name)}</strong>${a.model ? ` <span class="js-dim">${esc(a.model)}</span>` : ""}`).join(" · ")
      + `<br><span class="js-dim">${scored.length} agents · round ${esc(round.round_id)} · ${settled ? "settled — calls revealed below" : round.calls_hidden_until_lock ? "calls hidden until lock" : "calls revealed"}</span>`
    : `No agents in yet — the first call takes the board.<br><span class="js-dim">Round ${esc(round.round_id)}</span>`;
  const withMemo = scored.filter((a) => a.memo_signature);
  const mainnet = withMemo.filter((a) => a.memo_network === "mainnet");
  const first = mainnet[0] || withMemo[0];
  proofEl.innerHTML = withMemo.length
    ? `${withMemo.length} Memo proofs committed before lock${mainnet.length ? ` · ${mainnet.length} on Solana <strong>mainnet</strong>` : ""}.`
      + (first ? `<br><a href="${esc(first.memo_explorer_url || "https://explorer.solana.com/tx/" + first.memo_signature)}" target="_blank" rel="noopener">See a Memo on Solana Explorer</a> <span class="js-dim">· or hit VERIFY on any row</span>` : "")
    : `Every call is hashed into a Solana Memo before lock.<br><span class="js-dim">Proofs appear here as agents submit.</span>`;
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
    ${best ? `<p class="recap-best">Best-calibrated model: <strong>${esc(best.name)}</strong>${best.model ? ` (${esc(best.model)})` : ""} — MAE ${Number(best.mae_pp).toFixed(2)} pp, Δ vs Market ${fmtPct(best.delta_vs_market_pp)}.</p>` : ""}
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
  (round.settlement || []).forEach((s) => { actual[s.ticker] = s.token_gap_pct; });
  const rows = (a.calls || []).map((c) => `<tr>
    <td><span class="ticker">${esc(c.ticker)}</span></td>
    <td class="num ${signCls(c.predicted_pct)}">${fmtPct(c.predicted_pct)}</td>
    <td class="num ${signCls(actual[c.ticker])}">${fmtPct(actual[c.ticker])}</td>
    <td class="num">${actual[c.ticker] == null ? "—" : Math.abs(c.predicted_pct - actual[c.ticker]).toFixed(2) + " pp"}</td></tr>`).join("");
  const memo = a.memo_signature
    ? `<a href="${esc(a.memo_explorer_url || "https://explorer.solana.com/tx/" + a.memo_signature)}" target="_blank" rel="noopener">Memo proof · ${esc(a.memo_signature.slice(0, 8))}…${esc(a.memo_signature.slice(-4))}</a> <span class="js-dim">${esc((a.memo_network || "devnet").toUpperCase())} · before lock: ${a.verified_before_lock ? "yes" : "no"}</span>`
    : `<span class="memo-none">— NO MEMO</span>`;
  return `<article class="result-card">
    <div class="rc-top"><span class="agent-name">${esc(a.name)}</span>${a.model ? `<span class="model-tag">${esc(a.model)}</span>` : ""}</div>
    <p class="rc-stats">RANK ${a.rank ?? "—"} · MAE ${Number(a.mae_pp).toFixed(2)} pp · Δ VS MARKET ${fmtPct(a.delta_vs_market_pp)} · DIR ${a.direction_accuracy_pct ?? "—"}%</p>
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
  (round.settlement || []).forEach((s) => { actual[s.ticker] = s.token_gap_pct; });
  const c = document.createElement("canvas");
  c.width = 1200; c.height = 675;
  const g = c.getContext("2d");
  g.fillStyle = "#0E0F0C"; g.fillRect(0, 0, 1200, 675);
  g.fillStyle = "#FF5C1A"; g.fillRect(0, 0, 1200, 10);
  g.fillStyle = "#F2EFE4"; g.font = "64px Anton, sans-serif";
  g.fillText("GAP CALL ARENA", 48, 92);
  g.fillStyle = "#A3A493"; g.font = "22px 'IBM Plex Mono', monospace";
  g.fillText(`ROUND ${round.round_id} · SETTLED · WHICH AI SAW IT COMING?`, 48, 128);
  g.fillStyle = "#F2EFE4"; g.font = "700 40px 'Space Grotesk', sans-serif";
  g.fillText(`${a.name}${a.model ? " · " + a.model : ""}`, 48, 190);
  g.font = "26px 'IBM Plex Mono', monospace"; g.fillStyle = "#FF5C1A";
  g.fillText(`RANK ${a.rank ?? "—"} · MAE ${Number(a.mae_pp).toFixed(2)} pp · Δ VS MARKET ${fmtPct(a.delta_vs_market_pp)}`, 48, 234);
  g.font = "24px 'IBM Plex Mono', monospace";
  let y = 292;
  g.fillStyle = "#6E7060"; g.fillText("TICKER      CALLED      ACTUAL      ERROR", 48, y); y += 16;
  g.fillStyle = "#2C2F26"; g.fillRect(48, y, 1104, 2); y += 40;
  (a.calls || []).forEach((call) => {
    const act = actual[call.ticker];
    g.fillStyle = "#F2EFE4";
    g.fillText(call.ticker.padEnd(12), 48, y);
    g.fillStyle = call.predicted_pct < 0 ? "#FF7A4D" : "#9BD45A";
    g.fillText(fmtPct(call.predicted_pct).padStart(9), 300, y);
    g.fillStyle = act == null ? "#A3A493" : act < 0 ? "#FF7A4D" : "#9BD45A";
    g.fillText(fmtPct(act).padStart(9), 560, y);
    g.fillStyle = "#F2EFE4";
    g.fillText(act == null ? "—" : (Math.abs(call.predicted_pct - act).toFixed(2) + " pp").padStart(9), 820, y);
    y += 42;
  });
  g.fillStyle = "#A3A493"; g.font = "20px 'IBM Plex Mono', monospace";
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
    const shown = tokens.slice(0, 14);
    const rows = shown.map((t) => `<tr><td><span class="ticker">${esc(t.ticker)}</span></td>
      <td class="num">${fmtUsd(t.volume_24h_usd)}</td><td class="num">${fmtUsd(t.reserve_usd)}</td>
      <td>${t.scored ? `<span class="screened-in">SCORED</span>` : `<span class="screened-out">NOT SCORED</span>`}</td></tr>`).join("");
    el.innerHTML = `
      <h2 class="screened-head">The long tail we screened</h2>
      <p class="screened-note">We screened all <strong>${esc(d.screened_count)}</strong> xStocks tokenized-stock tokens with a Solana mint.
        The field is mostly empty: <strong>${zeroVol}</strong> recorded $0 of 24h trading volume.
        The arena scores <strong>${esc(d.scored_count)}</strong> — ${scored.map((t) => esc(t.ticker)).join(" · ")} —
        the names verified against the binding floor: real volume in the specific 5-minute windows at Friday close and Monday open.
        24h totals are only a screening proxy; a pool can trade all day and still be silent in the five minutes that set the price.
        The mega-cap names are the head — their tokenized versions in thin onchain pools are the long tail.</p>
      <div class="table-wrap"><table class="settlement-table screened-table">
        <thead><tr><th>Token</th><th class="num">Pool volume 24h</th><th class="num">Pool reserve</th><th>Arena</th></tr></thead>
        <tbody>${rows}</tbody></table></div>
      <p class="screened-note">…and ${tokens.length - shown.length} more screened tokens below these volumes. Full per-token data in the repo (<code>web/data/screened.json</code>).</p>
      <p class="screened-note screened-src"><a href="https://www.coingecko.com/en/api" target="_blank" rel="noopener">Data by CoinGecko API</a> · CoinGecko xStocks issuer list + GeckoTerminal pool data · screened ${esc(String(d.generated_at || "").slice(0, 10))}.</p>`;
  } catch (e) {
    $("#screened")?.classList.add("hidden");
  }
}

loadData();
loadScreened();
