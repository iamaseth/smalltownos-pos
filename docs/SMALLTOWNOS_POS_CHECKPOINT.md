# SmalltownOS POS — Durable Project Checkpoint

## Status

Active.

## Critical architecture decision

Decided by the owner on 2026-12-06 (replaces the 2026-09-26 decision below).

### The SmalltownOS POS is this repository

<https://github.com/iamaseth/smalltownos-pos> (Express + SQLite + Next.js + Electron, built on the
open-source FloCafe code).

- BackStreet Riverside runs the `deploy/backstreet-v100` branch on Railway (`backstreet-pos`).
- The demo (`backstreet-demo`) runs the `purchasing-records` branch. Every POS change also goes to
  the demo.

### The Lovable POS is not valid

The Lovable project (`d80fe793-ea84-405a-800a-aba630890128`) is no longer the POS. Do not build on
it or take data from it.

### FloCafe upstream

<https://github.com/FreeOpenSourcePOS/FloCafe> — the code this repository started from. Preserve
FloCafe's MIT license and attribution.

## What to reuse/adapt from FloCafe

FloCafe already provides, and this POS keeps building on:

- local/offline POS operation
- multiple server/waiter devices
- shared/open orders and tabs
- tables
- staff/PIN/permissions
- modifiers/add-ons
- KDS
- printing
- payment workflows
- WebSocket/local-network synchronization
- held orders
- phone-oriented workflows
- inventory/recipe concepts where useful

Do not copy UI blindly. SmalltownOS should have its own simpler, modern, phone-first interface.

## First SmalltownOS POS priority

Make order entry extremely fast and easy during busy service.

Initial proof:
1 bar + 1 main register + 2 server phones.

Target server flow:
PIN -> Open Orders / Tables -> select or create order -> tap products -> Send.

Requirements:

- large touch targets
- favorites/recent items
- quick category switching
- current order always visible
- common drink in roughly 2–3 taps
- no repeated order/table selection
- no unnecessary confirmation screens
- multiple phones share the same live order
- staff attribution retained
- register sees changes quickly
- cash finalized at main register
- authorized electronic/KHQR closing later after confirmed payment

## Accounting boundary

SmalltownOS POS owns operational POS state.

Emerald Ledger remains the accounting system of record for:

- general ledger
- statements
- AP
- cash/bank/KHQR clearing
- accounting-side inventory/COGS
- reconciliation
- periods
- audit

Do not burden the ordering UI with accounting complexity.

## Later integration direction

Verified/finalized POS transactions should eventually emit durable idempotent events toward SmalltownOS/Emerald Ledger.

Initial event families:

- sale.finalized
- payment.captured
- payment.refunded
- sale.voided
- inventory.demand_recorded
- register.cash_movement_recorded

## Deferred until core ordering works

- Voice Capture ordering
- deeper KHQR integration
- Khmer localization enhancements
- SmalltownOS universal login
- Emerald Ledger event posting
- advanced multi-location/cloud features

## Important history

- 2026-09-26: the Lovable POS was named the actual POS and this fork a reference library.
- 2026-12-06: reversed by the owner. This repository is the POS; the Lovable POS is not valid.

## Resume

1. Work in this repository; the live branch is `deploy/backstreet-v100`.
2. Every POS change also goes to the demo (`purchasing-records`).
3. Emerald Ledger (`iamaseth/emerald-ledger`) is the accounting system; see its `docs/POS_SOURCE.md`.
