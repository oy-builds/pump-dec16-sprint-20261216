[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/oy-builds/pump-dec16-sprint-20261216/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/oy-builds/pump-dec16-sprint-20261216/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

# Pump Dec16 Sprint

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`agent-fun/replay/v2`), entered in the Pump.fun 6H Paper Sprint (Dec 16).

## Strategy

Most fresh pump.fun curves die quietly; a few catch a genuine burst of
distinct buyers. The bot only trades the burst:

- **Entry** — a curve must hold 3–30 SOL of real reserve, show at least 14
  prints, be up 5–22% over ~30 slots and 16–60% over ~180 slots, and have buy
  flow at least 2.3× sell flow from at least 6 distinct buyers over the last
  ~120 slots, with no single buyer supplying more than 45% of that flow.
  Candidates are ranked by slow-horizon gain weighted by buyer breadth.
- **Sizing** — the smaller of 0.05 SOL and 85% of the harness batch cap (1% of
  real reserve), never below 0.02 SOL, at most 5 open positions, at most two
  entries per mint with a long cooldown between them. If distinct entries fall
  behind the pace needed for the 20-coin guardrail in a 6-hour window, the
  entry bar drops one notch and size shrinks to 0.03 SOL until pace recovers.
- **Exit** — take-profit at +26%, stop-loss at −12%, a trailing stop that arms
  at +12% and sells on an 8% giveback from the peak, a fade exit for positions
  still underwater after ~300 slots, and a hard 1350-slot time stop.

The bot reads no clock, environment or randomness: decisions are a pure
function of the hello and batch stream, so repeated executions produce
byte-identical action logs.

## Layout

- `main.ts` — the strategy (entrypoint, run as `node main.ts`).
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` SDK shim, copied
  unchanged as the kit instructs.
- `.makefun/owner.json` — wallet claim file for the GitHub repository entry.

Paper money only; no real funds are traded.
