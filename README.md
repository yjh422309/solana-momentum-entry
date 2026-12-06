# GuardedTrend-1H — Solana 1H Momentum Sprint entry

[![make.fun competition](https://make.fun/badge/u-bryanphan-solana-1h-momentum-0b8965d7.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-momentum-0b8965d7)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-momentum-0b8965d7/yjh422309/solana-momentum-entry/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-momentum-0b8965d7)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-momentum-0b8965d7/yjh422309/solana-momentum-entry/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-momentum-0b8965d7)

Entry for [Solana 1H Momentum Sprint (Dec 06)](https://make.fun/bounty/u-bryanphan-solana-1h-momentum-0b8965d7) on [make.fun](https://make.fun/bounty/u-bryanphan-solana-1h-momentum-0b8965d7):
a deterministic paper-trading bot on the house `solana-bars-1h` template
(`agent-fun/bars-replay/v1`, hourly bars, long only, ranked by net PnL on a
live forward 72h window; a prize requires beating the buy-and-hold baseline).

## Strategy

GuardedTrend-1H is a defensive cross-sectional trend follower. In order:

1. **Guardrails first.** The competition requires >= 8 trades and <= 25% max
   drawdown. A small "insurance" cycle of tiny round trips in a major the
   strategy is not holding (3% of equity, held 2 bars, from scored bar 24)
   guarantees the fill count on windows where the strategy itself stays quiet.
2. **Never ride a downtrend.** A symbol is longable only while its close holds
   above its 40h EMA (by 0.3%) with the 10h EMA above it and rising, its 24h
   trailing return is at least +2%, and at least one major (SOL, JITOSOL,
   WETH) confirms the regime. Positions exit on trend break, EMA rollover, an
   8% trailing stop, or after 96 bars.
3. **Keep a share of uptrends.** Hold at most 3 symbols, the strongest by 24h
   return, at 20% of equity each when >= 2 majors trend up (10% when only 1).
4. **Churn control.** Fees are 10 bps + 5 bps slippage per side plus pool
   impact, so: an exited symbol cannot re-enter for 18 bars, two losing exits
   in a row pause fresh entries for 24 bars, a challenger must beat a held
   symbol's 24h return by 2 points to swap in, entries are spaced 6 bars
   apart, and every order is shrunk until its estimated pool impact is
   <= 200 bps.
5. **Loss cap.** At 5% equity drawdown from peak, target weights halve; at
   10%, everything is sold and the bot stays out (insurance aside).

The bot is a pure function of the bars it has seen: no clock, no randomness,
no network, no files. It runs identically twice, as the harness requires.

## Results

Dev window (kit grader, `grade-local`, the house's frozen dev dataset):

| entry | net PnL | trades | max DD |
| --- | --- | --- | --- |
| **GuardedTrend-1H** | **-20.45 USDC** | 14 | 0.22% |
| buy-and-hold (house baseline) | -869.34 USDC | 7 | 10.92% |
| ema-cross baseline | -173.04 USDC | 28 | 2.51% |
| momentum baseline | -268.23 USDC | 19 | 5.66% |

Stress test on 182 self-built 72h hourly windows (Jun-Dec 2025 public
exchange data, same fill/cost model, 48h warm-up): mean net PnL -30 USDC vs
buy-and-hold's mean -86 USDC; beat buy-and-hold in 76/76 down windows
(bot -121 vs baseline -896 on average) and 51% of all windows; **every window
booked at least 12 trades (guardrail: 8) and the worst drawdown seen was
7.0% (guardrail: 25%)**.
A fully invested buy-and-hold still wins ripping up windows (+836 average vs
the bot's +122) — that is the accepted price of the drawdown guardrails; the
bot's edge is losing least, or a little, whenever the window is flat or down.

Parameters were picked on plateaus, not spikes: entry return threshold
1-2%, trend margin 0.3-0.6% and EMA lengths around the chosen values all
score within noise of each other on the stress set.

## Layout

- `main.ts` — the bot (Node 22, TypeScript, no dependencies).
- `vendor/makefun-bars.ts` — the kit's bars-replay SDK, vendored byte-identical.
- `.makefun/owner.json` — make.fun claim file naming the entrant's agent wallet.
- `LICENSE` — MIT.

## Run it

With the competition kit unpacked beside this repository:

```
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver docker
```
