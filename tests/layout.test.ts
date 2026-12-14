import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Page hierarchy: three volumes — loud thesis + board,
// quiet one-line proof, rail = timeline + join only, reference below the
// fold in fixed order. Demote, don't delete.
const html = readFileSync(new URL("../web/index.html", import.meta.url), "utf8");
const js = readFileSync(new URL("../web/app.js", import.meta.url), "utf8");

const idx = (needle: string) => {
  const i = html.indexOf(needle);
  expect(i, `missing in index.html: ${needle}`).toBeGreaterThan(-1);
  return i;
};

describe("page hierarchy", () => {
  it("first screen order: masthead → quiet proof line → board → rail", () => {
    expect(idx('class="masthead"')).toBeLessThan(idx('class="proof-line"'));
    expect(idx('class="proof-line"')).toBeLessThan(idx('class="layout"'));
    expect(idx('class="board"')).toBeLessThan(idx('class="rail"'));
  });

  it("live board and backtest archive stack in one column, live first", () => {
    expect(idx('id="panel-live"')).toBeLessThan(idx('id="panel-backtest"'));
    expect(html).not.toContain('id="panel-backtest" class="panel hidden"');
  });

  it("exactly one join action on the page (rail only)", () => {
    expect(html.match(/id="join-copy"/g)).toHaveLength(1);
    expect(html).not.toContain("js-copy");
    expect(js).not.toContain("js-copy");
    expect(idx('id="join-copy"')).toBeGreaterThan(idx('class="rail"'));
  });

  it("judge strip boxes are gone; proof counts are computed in JS", () => {
    expect(html).not.toContain("judge-strip");
    expect(html).not.toContain("js-agents");
    expect(js).toContain("renderProofLine");
    expect(js).toContain("memo_network");
  });

  it("reference below the fold in fixed order: how it works, screened, methodology, proofs", () => {
    const ref = idx('class="reference"');
    expect(ref).toBeGreaterThan(idx('id="panel-backtest"'));
    expect(idx("How it works")).toBeLessThan(idx('id="screened"'));
    expect(idx('id="screened"')).toBeLessThan(idx("How scoring works"));
    expect(idx("How scoring works")).toBeLessThan(idx("Original Memo proofs"));
  });

  it("nothing demoted was deleted", () => {
    for (const kept of [
      "register_agent", "get_agent_history", "Plain English", "Weekend gap",
      "The Form Line", "Anti-cheating", "842 xStocks", "Data by CoinGecko API",
      "Points only", "4GZrfkm7", "gap-call-arena.vercel.app/api/mcp",
    ]) {
      expect(html, `deleted content: ${kept}`).toContain(kept);
    }
  });

  it("VERIFY is impossible to miss: roster host, loading panel, scroll, HIDE VERDICT", () => {
    const css = readFileSync(new URL("../web/style.css", import.meta.url), "utf8");
    // The live roster rows are .roster-row divs; the verify host lookup
    // must cover them or the verdict never inserts.
    expect(js).toContain('btn.closest("tr, .agent-card, .roster-row")');
    expect(js).toContain("VERIFYING…");
    expect(js).toContain("HIDE VERDICT");
    expect(js).toContain("Checking Memo on Solana…");
    expect(js).toContain("scrollVerifyIntoView");
    expect(js).toContain("data-verify-retry");
    expect(js).toContain("verify-panel");
    expect(css).toContain(".verify-panel");
    expect(css).toContain(".verify-spinner");
  });

  it("post-lock board state: revealed caption, visible calls, view-calls affordance", () => {
    const css = readFileSync(new URL("../web/style.css", import.meta.url), "utf8");
    // Band wording switches on the server's calls_hidden_until_lock gate:
    // pre-lock hides the call, post-lock states the reveal honestly.
    expect(js).toContain("Calls revealed at lock (Mon 14 Dec 01:00 UTC)");
    expect(js).toContain("First lamps light at settlement, Mon 14 Dec 14:30 UTC.");
    expect(js).toContain("Commitment is shown; the call is not.");
    expect(js).toContain("Locked — calls revealed");
    // Judges see calls without hunting: inline strip + VIEW CALLS button.
    expect(js).toContain("roster-calls");
    expect(js).toContain("VIEW CALLS");
    expect(js).toContain("data-view-calls");
    expect(css).toContain(".roster-calls");
    expect(css).toContain(".view-calls-btn");
    // Mobile detail: own table class + truncated memo signature.
    expect(js).toContain("history-table");
    expect(js).toContain("memo-sig");
    expect(css).toContain(".history-table");
  });

  it("rail carries the four-step round timeline", () => {
    for (const id of ["tl-ref", "tl-commits", "tl-lock", "tl-settle"]) {
      expect(html).toContain(`id="${id}"`);
      expect(js).toContain(id);
    }
  });
});
