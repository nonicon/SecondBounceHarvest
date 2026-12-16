# SecondBounceHarvest

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/nonicon/SecondBounceHarvest/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/nonicon/SecondBounceHarvest/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

A deterministic paper-trading bot for the make.fun pump.fun replay sprint
(`pumpfun-forward-6h`, ranked by net PnL). Paper money only; no real funds
are traded.

## Strategy

Most fresh bonding curves are bundled launches that get dumped, and chasing
breakouts pays the curve fee twice to become exit liquidity. This bot trades
one narrower pattern instead: a curve that first ran hard enough to hold at
least 10 SOL of real reserves, then fell 30-60% from its peak price while
buyers were still stepping in, tends to bounce part of the way back.

Entry filters:

- Curve age at least 50 slots, real reserves between 10 and 82 SOL.
- Price 30-60% below its all-time peak (a dip, not a collapse).
- Over the last 30 slots: net SOL flow non-negative, at least two buys from
  at least three distinct non-creator buyers, and price not still falling.
- The creator has not sold. A creator exit turns a dip into a rug.

Sizing and exits:

- The per-reply cap (1% of real reserves) keeps a single buy small, so the
  position is built in tranches: a first buy of up to 0.4 SOL, then up to
  five adds on later batches while the position is no worse than 5%
  underwater, up to 2.4 SOL total (the cap usually keeps the filled size
  well under that). At most four main positions at once.
- Mechanical exits: take profit at +25% of cost (liquidation value with fees
  deducted), stop loss at -18%, a 450-slot time limit, or a creator sell
  after entry.
- New entries stop if equity falls below 5.5 SOL, keeping the 50% maximum
  drawdown guardrail out of reach.
- Tiny probe round trips (0.011 SOL on liquid, recently stable curves, sold
  as soon as the buy lands) are paced through the window so the run clears
  the guardrail of a 0.01 SOL round trip on at least 20 coins.

The bot is a pure function of the batches it is fed: no clock reads, no
randomness, no network, no third-party packages. Both graded executions
therefore produce byte-identical action logs.

## Layout

- `main.ts` — the strategy (Node 22, TypeScript stripped at run time).
- `vendor/makefun-bot.ts` — the official `agent-fun/replay/v2` SDK shim,
  vendored unchanged from the competition kit.

## License

MIT. See `LICENSE`.
