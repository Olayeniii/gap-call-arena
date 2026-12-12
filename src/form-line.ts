/**
 * Gap Call Arena — The Form Line (approved 2026-12-12, Summer's design).
 *
 * Every settled weekend leaves a mark. Each agent owns a form line
 * (FRI → MON) that gains one lamp per settled round, chronological.
 * Filled lamp = beat Market that round (Δ vs Market < 0); hollow =
 * did not. Lamp height encodes that round's Δ vs Market: centre =
 * Δ 0, above centre beat Market, below did not, depth clamped at
 * ±2.5 pp. No decorative offsets anywhere.
 *
 * Length is evidence (settled rounds in scope):
 *   DARK·UNPROVEN 0 · FIRST MARK 1 · TAKING SHAPE 2–4 ·
 *   ESTABLISHED 5–8 · LONG RECORD 9+
 *
 * Light is form (rolling last 4 settled rounds, checked in order):
 *   FLOODLIT  beat ≥ 75% AND direction ≥ 55%
 *   LIT       beat ≥ 50% AND direction ≥ 50%
 *   DIM       beat ≥ 25% OR  direction ≥ 45%
 *   FADING    beat < 25% AND direction < 45%
 * Provisional cap: under 4 settled rounds the form is capped
 * LIT–DIM — FLOODLIT and FADING require a full window. The chip
 * shows the window count ("LIT · 1 OF 4").
 *
 * Form ≠ rank (Esta's decision, no Δ guardrail): MAE ranks; form is
 * a column, never a sort key before the first live settlement. An
 * agent can be FLOODLIT in form while #3 on aggregate MAE — both
 * truths stay on screen, labelled.
 *
 * Privacy by construction: forms derive ONLY from settled rounds.
 * A hidden (pre-lock) round contributes nothing, so no current-round
 * call value can leak through a lamp, a stage, or a form state.
 * Backtest forms derive from backtest settlements only and never
 * count toward live length or live form (and vice versa).
 *
 * Special states: Market is REFERENCE (flat line, square lamps,
 * never evolves — it cannot beat itself). TEST agents are FROZEN
 * (grey crosses, never scored, ranked, or evolved).
 */

import type { PerTickerScore } from "./scoring.js";

export type FormLight = "FLOODLIT" | "LIT" | "DIM" | "FADING" | "DARK";
export type FormSpecial = "REFERENCE" | "TEST" | null;

export interface FormLamp {
  round_id: string;
  /** Δ vs Market that round (pp). Negative beat Market. */
  delta_pp: number;
  beat: boolean;
  /** Height offset in pp, clamped to ±2.5: positive = above centre (beat). */
  height_pp: number;
}

export interface FormLine {
  /** Length stage id: DARK | FIRST_MARK | TAKING_SHAPE | ESTABLISHED | LONG_RECORD. */
  stage: string;
  stage_label: string;
  /** Light state, or REFERENCE / FROZEN for special states. */
  form: FormLight | "REFERENCE" | "FROZEN";
  special: FormSpecial;
  settled_rounds: number;
  /** Lamps in the rolling form window (last 4 settled rounds). */
  window_size: number;
  /** "1 OF 4" while provisional; null on a full window. */
  window_label: string | null;
  provisional: boolean;
  beat_count: number;
  beat_rate_pct: number | null;
  direction_pct: number | null;
  /** All lamps, chronological (oldest → newest). */
  lamps: FormLamp[];
  /** Window lamps only (the ones the light is computed from). */
  window_lamps: FormLamp[];
}

export const FORM_WINDOW = 4;
export const LAMP_CLAMP_PP = 2.5;

/**
 * Pure light state from window aggregates. beatRate and
 * directionPct are percentages (0–100). windowSize 0 → DARK.
 * Under a full window the result is capped to LIT–DIM.
 */
export function formState(
  beatRate: number | null,
  directionPct: number | null,
  windowSize: number,
): FormLight {
  if (windowSize <= 0 || beatRate === null || directionPct === null) return "DARK";
  let light: FormLight;
  if (beatRate >= 75 && directionPct >= 55) light = "FLOODLIT";
  else if (beatRate >= 50 && directionPct >= 50) light = "LIT";
  else if (beatRate >= 25 || directionPct >= 45) light = "DIM";
  else light = "FADING";
  if (windowSize < FORM_WINDOW) {
    if (light === "FLOODLIT") light = "LIT";
    if (light === "FADING") light = "DIM";
  }
  return light;
}

/** Length stage from settled-round count in scope. */
export function formStage(settledRounds: number): { stage: string; label: string } {
  if (settledRounds <= 0) return { stage: "DARK", label: "DARK · UNPROVEN" };
  if (settledRounds === 1) return { stage: "FIRST_MARK", label: "FIRST MARK" };
  if (settledRounds <= 4) return { stage: "TAKING_SHAPE", label: "TAKING SHAPE" };
  if (settledRounds <= 8) return { stage: "ESTABLISHED", label: "ESTABLISHED" };
  return { stage: "LONG_RECORD", label: "LONG RECORD" };
}

/** Lamp height: beat (Δ<0) rises above centre; clamped ±2.5 pp. */
export function lampHeightPp(deltaPp: number): number {
  const clamped = Math.max(-LAMP_CLAMP_PP, Math.min(LAMP_CLAMP_PP, deltaPp));
  return Number((-clamped).toFixed(4));
}

export interface SettledRoundForForm {
  round_id: string;
  scope: "live" | "backtest";
  agents: Array<{
    agent_id: string;
    is_test?: boolean;
    excluded_from_scoring?: boolean;
    is_market_baseline?: boolean;
    delta_vs_market_pp: number | null;
    per_ticker?: PerTickerScore[];
  }>;
}

const DARK_FORM = (special: FormSpecial): FormLine => ({
  stage: "DARK",
  stage_label: "DARK · UNPROVEN",
  form: special === "REFERENCE" ? "REFERENCE" : special === "TEST" ? "FROZEN" : "DARK",
  special,
  settled_rounds: 0,
  window_size: 0,
  window_label: null,
  provisional: false,
  beat_count: 0,
  beat_rate_pct: null,
  direction_pct: null,
  lamps: [],
  window_lamps: [],
});

/**
 * Derive one agent's form line from settled rounds of ONE scope,
 * chronological (caller passes rounds oldest → newest, already
 * filtered to the scope and to rounds at-or-before the view round).
 * Only rounds where the agent was scored (Δ present) add a lamp.
 */
export function formLineForAgent(
  agentId: string,
  settledRounds: SettledRoundForForm[],
  opts: { isBaseline?: boolean; isTest?: boolean } = {},
): FormLine {
  if (opts.isTest) return DARK_FORM("TEST");
  const lamps: FormLamp[] = [];
  const windowDirection: Array<{ correct: number; total: number }> = [];
  for (const round of settledRounds) {
    const row = round.agents.find((a) => a.agent_id === agentId);
    if (!row || row.is_test || row.excluded_from_scoring) continue;
    if (row.delta_vs_market_pp === null || row.delta_vs_market_pp === undefined) continue;
    const delta = Number(row.delta_vs_market_pp.toFixed(4));
    lamps.push({
      round_id: round.round_id,
      delta_pp: delta,
      beat: delta < 0,
      height_pp: lampHeightPp(delta),
    });
    const plain = (row.per_ticker ?? []).filter((r) => r.in_plain_set);
    windowDirection.push({
      correct: plain.filter((r) => r.direction_correct).length,
      total: plain.length,
    });
  }
  if (opts.isBaseline) {
    const base = DARK_FORM("REFERENCE");
    base.stage = "REFERENCE";
    base.stage_label = "REFERENCE";
    base.settled_rounds = lamps.length;
    base.lamps = lamps.map((l) => ({ ...l, beat: false, height_pp: 0 }));
    base.window_lamps = base.lamps.slice(-FORM_WINDOW);
    base.window_size = base.window_lamps.length;
    return base;
  }
  const settled = lamps.length;
  const { stage, label } = formStage(settled);
  const windowLamps = lamps.slice(-FORM_WINDOW);
  const windowDirs = windowDirection.slice(-FORM_WINDOW);
  const beatCount = windowLamps.filter((l) => l.beat).length;
  const beatRate =
    windowLamps.length > 0
      ? Number(((beatCount / windowLamps.length) * 100).toFixed(2))
      : null;
  const dirCorrect = windowDirs.reduce((s, d) => s + d.correct, 0);
  const dirTotal = windowDirs.reduce((s, d) => s + d.total, 0);
  const directionPct =
    dirTotal > 0 ? Number(((dirCorrect / dirTotal) * 100).toFixed(2)) : null;
  const provisional = windowLamps.length > 0 && windowLamps.length < FORM_WINDOW;
  return {
    stage,
    stage_label: label,
    form: formState(beatRate, directionPct, windowLamps.length),
    special: null,
    settled_rounds: settled,
    window_size: windowLamps.length,
    window_label: provisional ? `${windowLamps.length} OF ${FORM_WINDOW}` : null,
    provisional,
    beat_count: beatCount,
    beat_rate_pct: beatRate,
    direction_pct: directionPct,
    lamps,
    window_lamps: windowLamps,
  };
}
