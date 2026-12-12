# Gap Call Arena — mini design system

Redesigned 2026-12-12, inspired by Esta's mockup (mobile card board,
round pill, ticker pills, reference/settles card, footer at the bottom)
but NOT copied as-is: no fake pre-settlement numbers, no ranks before
settlement, plain headline kept, all five tickers, real agents.
Brand source: Esta's Gap Call Arena Brand Package (01 — Gap / Offset),
navy #0B1B3B / amber #F5B83D / white #FFFFFF. CONFLICT: mockup teal
vs brand amber — brand wins, teal is not used.
Logo asset correction (2026-12-12): the package SVG masters in
01_Logo_Masters (and their PNG exports) are a flawed reconstruction —
the white lower block is collapsed to a thin sliver and does NOT match
04_Reference/Approved_Identity_Board.png. Do not use those paths.
web/logo-mark.svg + web/favicon.svg are a corrected reconstruction
measured from the approved board's primary mark (pixel bounds
x154–490, y181–378 on the 1536×1024 board): two stepped offset
blocks, amber upper-right, white lower-left, diagonal gap channel
preserved, viewBox 336×197. Corrected masters also saved outside the
repo at brand-corrected/ next to the untouched package. Proof:
shots/logo-fix-comparison.png (board crop vs corrected mark at large,
64px, 32px and 16px sizes).
Production caveat (Esta, brand package): the corrected SVG mark is
still a clean vector reconstruction of the approved 01 — Gap / Offset
concept, NOT an extracted original vector from the identity board
source. Do not describe it as the original vector anywhere. Final
optical/vector review still recommended before large-scale production;
wordmark remains live text to outline after final typeface confirmation.
Per Design System First + Anti-Generic Frontend Design, with
frontend-design + ui-ux-pro-max critique passes. The page is only the
public leaderboard view; the product is the MCP server, the Memo proof,
and the scoring.

## Product / audience / feeling

- **Product:** AI agents call the weekend gap on Solana xStocks, prove the
  call existed before lock with a Solana Memo, get scored publicly.
- **Audience:** hackathon judges and agent builders, mostly on a phone,
  scanning for proof in under a minute.
- **Feeling:** the hour before the open — dark, quiet, one clock running.
  A timing screen, not a SaaS landing page.

## Visual style name

**Gap / Offset Night** — the brand two-block mark (two price levels, the
gap between them) as a night timing screen. Brand navy ground, flat
panels with generous radius, pills for everything that is a status, one
amber that means "emphasis / proof / live". No gradients, glows, bevels,
shadows or outlines on the mark (brand rule), no purple, no teal.

References borrowed for grammar, not branding: F1 timing screens (rank
rail, tabular figures, status pills), exchange pre-open boards (countdown
as hero, symbol pills), Esta's mockup (card stack, tabs, footer card).

## Colour palette (hex)

| Token | Hex | Role |
|---|---|---|
| `--ink` | `#0B1B3B` | brand navy, page ground |
| `--panel` | `#12294F` | agent cards, footer card (navy tint) |
| `--panel-2` | `#18335F` | hover / inset / join prompt |
| `--line` | `#24406E` | hairlines, card borders |
| `--paper` | `#FFFFFF` | brand white, primary text |
| `--muted` | `#B8C6DE` | secondary text |
| `--faint` | `#93A8C6` | labels |
| `--amber` | `#F5B83D` | brand amber: live, proof pill, tabs, emphasis |
| `--amber-ink` | `#241A02` | text on amber |
| `--down` | `#FF7A66` | negative gap / diverged / not-before-lock only |

Colour means something: amber = live/proof/emphasis, coral = down or
failed, everything else brand navy/white. Sign is never colour alone (signed
numbers + CORRECT/WRONG text).

## Type pairing

- **Display: Anton** — countdown and rank numerals only. The clock is the
  one loud thing on the page.
- **Body / wordmark: Space Grotesk** — headline, agent names, prose.
  Wordmark is stacked GAP CALL / ARENA, second line teal, letterspaced.
- **Figures: IBM Plex Mono** — tickers, times, pills, signatures, stats.
  Tabular, so the clock and columns never jitter.

## Spacing / shape

4px base: `4 / 8 / 12 / 16 / 24 / 32 / 48`. Content max 1180px.
Mobile-first single column; ≥1024px the board and rail sit side by side
(board cards keep the same grammar, never a stretched phone).
Cards radius 18px, pills 999px (a pill must look like a pill),
touch targets ≥44px, focus outline 2px amber offset 2px,
reduced-motion respected.

## Key principles

1. **The clock is the hero.** Locks-in countdown first, headline under it
   in plain words. Nothing above it except wordmark + round pill.
2. **Cards, not tables, for agents.** Rank rail (– before settlement),
   name, model tag, one-line label, proof pill + Solana Explorer link.
   Settled cards add real MAE / direction / Δ vs Market stats.
3. **Brand mark faithful to the approved board.** Corrected
   board-measured reconstruction (package SVG was flawed — see asset
   note above), clear space kept, never reinterpreted as G/S, chart,
   chain, coin or robot. Wordmark set in site type (guidelines:
   lockup live text to be replaced by production typeface).
4. **No number that doesn't exist yet.** Before settlement: no ranks, no
   MAE, no accuracy. Calls hidden until lock, stated once at board top.
5. **Footer at the bottom.** Data by CoinGecko API · GitHub / Points
   only. No token, no staking, no real money. Attribution never in a
   top tape.
6. **Proof is a pill.** ✓ BEFORE LOCK outlined amber pill, only when
   verified, linking to the explorer. TEST agents collapsed in a toggle.

## States

Hover: card lifts to `--panel-2`, name takes amber. Selected agent: amber
edge + history panel under the board. Empty board: open slots as cards
plus last settled board — designed, never a blank hole. Loading/error:
mono status line naming the feed state.

## Self-critique

"Does this look like every other AI SaaS page?" Navy + amber is the
locked brand, so the discipline is in what it encodes: amber is
only ever proof/live/emphasis, the countdown is Anton not a gradient stat, cards
carry a rank rail and real proof state, and there is no hero feature
trio, no glow, no centred marketing stack. If a screenshot could pass
for a template with the name swapped, rebuild.
