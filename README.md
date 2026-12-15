# Second-Wave Surfer — pump.fun 6H paper trading bot

![competition](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)
![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/xavier015869/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/rank.svg)
![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/xavier015869/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/reward.svg)

Entry for the make.fun bounty
[Pump.fun 6H Paper Trading Sprint](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5).
New to make.fun? Join with this referral link: https://make.fun/r/9d3wsaqp

## What it does

The bot speaks the `agent-fun/replay/v2` protocol: it reads a `hello` line,
then one `batch` of chain events per slot, and answers each batch with a
reply of `orders`. It runs as `node main.ts` on Node 22 with zero
dependencies; `vendor/makefun-bot.ts` is the official SDK shim and
`strategy.ts` holds all decisions. It is fully deterministic — no clock, no
environment, no randomness — so both grading executions agree byte for byte.

## Strategy: ride the second wave, never the launch

The per-reply buy cap (1% of a curve's real SOL reserve) makes brand-new
launches unbuyable in any size that matters, and most of them die within
minutes anyway. So the bot deliberately ignores the first wave and only buys
the **second wave**: a curve that has already proven some demand.

An entry needs all of the following at once:

- real SOL reserve between 3.5 and 62 SOL (enough for a real position
  under the cap, not so late that the curve is nearly complete), and that
  reserve still growing — net inflow, not churn;
- age between ~36 seconds and ~60 minutes;
- price up 5–85% over the last ~160 slots and 10–260% over the last ~700
  slots — rising, but not parabolic;
- buyers owning at least 68% of the last ~320 slots of SOL flow, with at
  least 0.8 SOL of flow across 10+ trades and no single whale dump.

Position size scales with signal conviction (0.14–0.45 SOL of the 10 SOL
bankroll) and is built over several batches, since the size cap applies per
reply. At most 5 positions are open at once.

Exits are mechanical and quick, because pump.fun reversals are fast:

- hard stop at −15% versus cost;
- trailing stop once a position is up 8% (sell if value falls to 85% of
  its peak);
- sell half at +35%, let the rest trail;
- leave if the real reserve drains below 62% of its entry level, if the
  position stalls for ~20 minutes without profit, or after ~43 minutes
  regardless;
- everything is sold before the window ends, and no new main trades open
  in the final stretch.

## Guardrail insurance

Qualification needs a ≥0.01 SOL round trip on at least 20 distinct mints.
The bot tracks completed round trips against elapsed slots; if the main
strategy falls behind pace, it temporarily loosens entry rules for small
(0.02 SOL), liquid, quick-exit round trips on fresh mints — with one
position slot reserved for them until the quota is banked — targeting 24
distinct mints for margin. A drawdown brake also shrinks position sizes if
equity falls well below the starting 10 SOL.

## Honest expectations

Pump.fun curves are brutally adversarial: fees take ~1.25% per side, fills
lag decisions by 2 slots, and most tokens go to zero. This bot's edge, if
any, is selectivity — trading rarely, only into confirmed buy pressure, and
cutting losers fast while letting the occasional runner pay for the rest.
It can still lose money in a bad 6-hour window; nothing here is financial
advice.
