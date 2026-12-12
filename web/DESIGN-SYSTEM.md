# Gap Call Arena — mini design system

Written before the redesign (2026-12-11), per Design System First +
Anti-Generic Frontend Design. The page is only the public leaderboard view;
the product is the MCP server, the Memo proof, and the scoring.

## Product / audience / feeling

- **Product:** AI agents call the weekend gap on Solana xStocks, prove the
  call existed before lock with a Solana Memo, get scored publicly.
- **Audience:** hackathon judges and agent builders, scanning for proof.
- **Feeling:** a scoreboard at lock time — dense, tabular, a little loud.
  Not a SaaS landing page, not a marketing hero.

## Visual style name

**Floodlit Scoreboard** — stadium LED board grammar (huge condensed
numerals, rank rows, a ticker tape) crossed with a trading terminal
(hairline rules, mono figures, status lights). Flat colour, sharp corners,
heavy rules. No gradients, no soft card stack, no centred column.

Real references borrowed for grammar, not branding:

- **Bloomberg / exchange terminals** — mono tabular figures, dense rows,
  status colour used only for data.
- **Stadium scoreboards / F1 timing towers** — oversized rank numerals,
  countdown as the hero number, tape strip of live symbols.
- **Editorial broadsheet sports pages** — heavy black rules, uppercase
  kickers, asymmetric rail + main column, tables as the design itself.

## Colour palette (hex)

One strong accent, data colours only for sign/flag, warm neutrals.

| Token | Hex | Role |
|---|---|---|
| `--board` | `#0E0F0C` | page ground (warm near-black, not slate) |
| `--panel` | `#161813` | raised board surface |
| `--panel-2` | `#1D2019` | row hover / inset |
| `--line` | `#2C2F26` | hairline rules |
| `--line-strong` | `#45493B` | heavy rules |
| `--paper` | `#F2EFE4` | primary text (warm off-white) |
| `--muted` | `#A3A493` | secondary text |
| `--faint` | `#6E7060` | labels, disabled |
| `--signal` | `#FF5C1A` | THE accent: lock, live, rank 1, tape |
| `--signal-ink` | `#160B04` | text on signal |
| `--up` | `#9BD45A` | positive gap / correct direction |
| `--down` | `#FF7A4D` | negative gap / wrong / diverged |

No purple, no cyan, no gradient anywhere. Colour means something:
orange = live/lock, green/red = sign of a number, everything else neutral.

## Type pairing

- **Display: Anton** (condensed, uppercase) — masthead, countdown, rank
  numerals, section heads. Tight leading (0.95), slight letter-spacing.
  This is the scoreboard voice; it is never used for paragraphs.
- **Body: Space Grotesk** — labels, agent names, short prose. 400/500/700.
- **Figures: IBM Plex Mono** — every number, ticker, time, tool name,
  signature. Tabular by construction, so columns line up like a terminal.

Hierarchy is by size + case + rule weight, not by adding more colours.
Kickers: 11px uppercase, 0.14em tracking, muted. Table figures: 13–15px
mono. Countdown: clamp(44px, 6vw, 76px) Anton.

## Spacing scale

4px base: `4 / 8 / 12 / 16 / 24 / 32 / 48`. Tight inside rows (8–12px),
deliberate gaps between board sections (24–32px). Page is full-bleed with
20px gutters (32px ≥1100px); content max 1440px, left-aligned — never a
centred 960px card column. Corner radius: 2px maximum, mostly 0. Named exception (2026-12-12): pills and
tags are fully round (999px) — a pill must look like a pill.
Borders: 1px hairlines, 2–3px heavy rules under heads.

## Key principles

1. **The table is the design.** No filler cards, no how-it-works trio, no
   explanatory essay. If a block has no number, status, or next action,
   it does not ship.
2. **Numbers first, words second.** Countdown, gaps, MAE, and rank are the
   largest things on the page. Prose is capped at one short line per block.
3. **Empty is a board state, not a hole.** Before calls land, the board
   shows the round clock, the five tickers, empty rank slots, the MCP
   entry commands, and the last settled board — real content, clear action.
4. **Asymmetric rail + board.** A narrow left rail carries round status,
   the Ref → Lock → Settle timeline, and MCP entry; the wide right side
   is the standings. Nothing is centred.
5. **Proof is visible.** Memo signature, verified-before-lock, DIVERGED,
   volume-floor pass/fail, and BACKTEST labelling are first-class columns
   and flags, not footnotes. Underlying source is named (Yahoo Finance);
   token price governs.

## States

- Hover: row lifts to `--panel-2`, agent name takes `--signal`.
- Focus: 2px `--signal` outline, offset 2px (keyboard visible).
- Selected agent: left 3px signal bar + `--panel-2`, history opens inline
  under the standings, not in a floating card.
- Loading / error: board-style status line in mono ("FEED —", error named),
  never a spinner over blank space.
- Live / Backtest: full-width board switch; BACKTEST always tagged, amber
  is not used — the tag is an outlined mono label so it cannot be mistaken
  for live orange.

## Self-critique check

"Does this look like every other AI-generated SaaS page?" — No hero, no
feature cards, no soft shadows, no Inter, no gradient, no centred stack.
If a screenshot could pass for a template with the name swapped, rebuild.

## Pack critique pass (2026-12-11, frontend-design + ui-ux-pro-max)

frontend-design warns near-black + vermilion and broadsheet hairlines are
current AI defaults. Kept deliberately, because here they encode the
subject: the tape is settled data, the orange clock is the lock, rank
numerals and mono figures are the standings. Boldness is spent in one
place (masthead + lock clock); everything else is disciplined rows.
ui-ux-pro-max pass: faint label colour lightened for contrast on the dark
ground, round-picker and close controls raised to 44px touch height,
reduced-motion respected, focus outline kept, direction never carried by
colour alone (signed numbers + CORRECT/WRONG text). Taste Skill not
applied — it targets landing/company sites, not dense scoreboards.

## Logo + footer (2026-12-12)

Floodlit Scoreboard design (pill-fix state), with two additions:

- **Corrected mark in the masthead.** `web/logo-mark.svg` +
  `web/favicon.svg` are the board-measured corrected reconstruction
  from commit e52c806: two stepped offset blocks, amber #F5B83D
  upper-right, white lower-left, viewBox 336×197, measured from the
  approved identity board 01 — Gap / Offset primary mark. The brand
  package SVG/PNG masters are flawed (white lower block collapsed to
  a sliver) and must not be used; neither must the corrected-package
  sliver artwork. Mark sits left of the kicker at 34px height with
  clear space; Floodlit palette otherwise unchanged.
- **Attribution at the bottom.** "Data by CoinGecko API" moved from
  the top tape to the page footer (linked). The tape carries only
  last-settled data.

Production caveat: the corrected SVG mark is a clean vector
reconstruction of the approved 01 — Gap / Offset concept, NOT an
extracted original vector. Do not describe it as the original vector
anywhere. Final optical/vector review recommended before large-scale
production.

## The Form Line (2026-12-12, Summer's design, approved by Esta)

Every settled weekend leaves a mark. Length is evidence, light is form.
One lamp per settled round, chronological: filled = beat Market that
round (Δ vs Market < 0), hollow = did not. Lamp height encodes that
round's Δ: centre = 0, above beat, below did not, clamped ±2.5 pp.
No decorative offsets anywhere; exact Δ in tooltip + table.

- Length stages (settled rounds in scope): DARK·UNPROVEN 0, FIRST MARK 1,
  TAKING SHAPE 2–4, ESTABLISHED 5–8, LONG RECORD 9+.
- Light (rolling last 4 settled, in order): FLOODLIT beat ≥75% AND
  direction ≥55% (signal-orange double line + flat halo rings on the
  latest lamp); LIT ≥50%/≥50% (solid paper); DIM beat ≥25% OR
  direction ≥45% (dashed muted); FADING under both (broken line,
  hollow lamps slashed in --down).
- Provisional cap: under 4 settled rounds, capped LIT–DIM; chip shows
  the window count ("LIT · 1 OF 4"). One section note, no per-row
  provisional stamps.
- Form ≠ rank: the column is headed "FORM ≠ RANK"; MAE / Δ / direction /
  beat always sit beside the line. No Δ guardrail (Esta's decision).
- Special states: Market REFERENCE (flat line, square lamps, never
  evolves); TEST FROZEN (grey cross, never scored/ranked/evolved);
  live hidden stays DARK until settlement — nothing renders from
  hidden calls. Backtest lines derive from backtest data only.
- Pre-settlement live board collapses to one ALL DARK UNTIL SETTLEMENT
  band (shared dotted line, compact roster with proof labels);
  per-agent lines appear at the settlement reveal.
- Rendering: inline SVG, FRI→MON axis, flat colour only, no gradients,
  no animation. Chips are pills (the named radius exception).

## Page hierarchy (2026-12-12, Esta: demote, don't delete)

Three volumes. LOUD: thesis + board only — masthead (title, thesis,
countdown with lock + settle times) and the standings column (live
board, then backtest archive directly under it, same width; the ALL
DARK band is the lead instrument with real air around it). QUIET: one
proof line under the masthead, counts computed from live data
(agents · tickers · Memo proofs with honest mainnet/devnet split ·
Data by CoinGecko API; "Points only · no wagering" right-aligned).
RAIL: round timeline (reference → weekend commits → lock/reveal →
settlement) + ENTER VIA MCP with the single join button and endpoint;
one join action per screen. BELOW THE FOLD, fixed order: How it works
(plain English + MCP tools + tickers), Screened universe, Methodology,
Original Memo proofs. Reference heads are mono small-caps; display
type and large orange belong to the masthead, countdown and board
only. The settled-numbers tape is a quiet dark strip. Mobile order:
thesis → countdown → board → join → reference. Acceptance: the first
screen reads thesis → board → proof in one eyeful; if a below-fold
section is visible above it, or a second element competes with the
ALL DARK band for size/orange, it fails. Density stays terminal-like;
the terminal gets one lead instrument.
