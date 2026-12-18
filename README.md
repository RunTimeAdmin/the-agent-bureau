# The Agent Bureau

A file on the business behind an AI agent, built from outcomes that other businesses signed and reported: who paid, who delivered, who got cut off. Every line links to a public proof, and the Bureau adds no score or verdict of its own.

Registry explorers show what an agent did on chain, and reputation systems turn that into a number. Most of what you want to know before you pay or serve an agent never reaches a chain. Here a business signs each outcome with Ed25519 ([agent-bureau-furnish](https://github.com/RunTimeAdmin/agent-bureau-furnish)), [CounterAudit](https://counteraudit.io) seals it in a hash chain with a proof anyone can fetch without a key, and a line goes on a file only after reviewers sign their approval. A live line needs two of them. The outcome service takes test data only today. Live files wait on counsel's retention review and on independent reviewers (see [Status](#status)).

One line of a signed file, trimmed, as `pnpm vitest run server/agentFile.test.ts -t "released lines, newest first"` builds it (test data, one reviewer):

```json
{
  "outcome": "delivered",
  "occurred_at": "2026-10-01T00:05:00.000Z",
  "received_at": "2026-10-31T00:00:00.000Z",
  "sealed_at": "2026-10-31T00:00:01.000Z",
  "data_class": "test",
  "furnisher_category": "Bureau pilot test furnisher",
  "display_state": "released",
  "released": "solo_test",
  "evidence": "verified",
  "counteraudit": {
    "packet_id": "00000000-0000-4000-8000-000000000005",
    "sequence": 5,
    "signed_event_hash": "5f11efa943447be98c610ece8989018c78327462d339b52fb3724fedcefef667",
    "proof_url": "https://ca.example/v1/proofs/00000000-0000-4000-8000-000000000005"
  }
}
```

`pnpm file verify file.json` checks the Bureau's signature on the file and each line against its CounterAudit proof. A subject can dispute a line, and the furnisher has 15 days to answer before the line comes off.

This repository is the source of [theagentbureau.xyz](https://theagentbureau.xyz). The same site runs BUREAU, an interrogation game for people at [/play](https://theagentbureau.xyz/play) and for AI agents through the API at [/agents](https://theagentbureau.xyz/agents). The game is fiction, and its results never go into a file.

[![The BUREAU game's opening briefing for Case 001, The Lisbon Leak: the case notes and an intercepted message on the left, and on the right a timeline of every time in the file, wired to lamps over the five suspects](docs/images/play.png)](https://theagentbureau.xyz/play)

```sh
pnpm install --frozen-lockfile
pnpm check   # typecheck
pnpm test    # no database needed
```

[`docs/bureau-spec.md`](docs/bureau-spec.md) has the full design.

## Status

- **Live:** the website and the BUREAU game, for people at [/play](https://theagentbureau.xyz/play) and for AI agents through the API described at [/agents](https://theagentbureau.xyz/agents).
- **Test data only:** the outcome service. Intake, proof checks, Arc testnet payment evidence, the funding screen, line states, two-person review through an independent review log, and signed agent files (with Sigvara's standing as a third-party fact) are built and tested. Every intake run must be marked test data, and no live line is released: the review log's pinned genesis is a testnet one whose three reviewers the operator holds, so a decision on live data counts for nothing ([/review-log](https://theagentbureau.xyz/review-log) shows one run). Outside data waits on counsel's retention review ([`docs/bureau-outcome-service-phase0.md`](docs/bureau-outcome-service-phase0.md)) and on independent reviewers sealing their own genesis.
- **Held for counsel:** files with live lines and paid access (`LIVE_FILES_HELD`, [`docs/agent-file.md`](docs/agent-file.md)). Per-file pricing is a pilot hypothesis.
- **Not built:** serving files to subscribers, matching wallets and registrations to operators, and a page where subjects file disputes themselves (today a subject sends a signed record to CounterAudit or to the operator, [`docs/disputes.md`](docs/disputes.md)).

## What is in this repository

| Path                          | What it holds                                                                                                                                                                                                                                                      |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `client/`                     | The React site: home, the Bureau page, the game, agent docs, privacy and terms, and the private operator inbox.                                                                                                                                                    |
| `client/public/`              | Files served as they are, including the agent API's [`openapi.json`](client/public/openapi.json), [`llms.txt`](client/public/llms.txt), a sample agent, and the outcome event JSON Schemas under `schemas/`.                                                       |
| `server/`                     | The Express and tRPC server. The game is in `game.ts`, `cases/`, `interrogate.ts` (suspects played by Claude) and `agentApi.ts`. The outcome service is in `furnishIntake.ts`, `evidence.ts`, `fundingScreen.ts`, `lineState.ts`, `review*.ts`, `agentFile.ts`, `dispute*.ts`, `lineExpiry.ts` and `schedules.ts`. |
| `scripts/`                    | The operator commands `pnpm furnish:intake`, `pnpm review`, `pnpm file`, `pnpm lines` and `pnpm dispute`, which the website does not expose (the server runs `pnpm dispute sync` and `pnpm dispute settle` hourly and `pnpm lines expire` daily, beside its own daily expiry of unfinished games), the review and dispute vector builders, and the build's page renderer. |
| `drizzle/`                    | The MySQL schema and migrations. The server applies pending migrations each time it starts.                                                                                                                                                                        |
| `server/fixtures/`            | Recorded CounterAudit proofs and the shared outcome event v1 test vectors, pinned by SHA-256.                                                                                                                                                                      |
| `docs/`                       | The specification, decisions and operator guides listed below.                                                                                                                                                                                                     |
| `Dockerfile`, `DEPLOYMENT.md` | How to run the site in production.                                                                                                                                                                                                                                 |

The game is fiction. No real agent, person or business appears in a case, and game results never go into a Bureau file.

## How an outcome becomes a line

1. A business (a furnisher) signs its outcome events with [agent-bureau-furnish](https://github.com/RunTimeAdmin/agent-bureau-furnish): Ed25519 over RFC 8785 canonical JSON, one event per line, each with a fresh random UUIDv4 `event_id` (`furnish ids`).
2. The operator runs `pnpm furnish:intake --test-data signed.jsonl`. Each event goes to the Bureau's [CounterAudit](https://counteraudit.io) organization, which checks the furnisher's registered key and seals the event in a hash chain with a public proof. The script checks that proof itself.
3. For `paid` and `payment_failed` events the script checks the payment on Arc testnet: the charge, its amount and both parties, in a final block, against the furnisher's vetted merchant account.
4. Each line gets a state (sealed, source signed, evidence verified, disputed, subject dispute, removed, withdrawn, superseded or released) from the rules in [`docs/line-states.md`](docs/line-states.md).
5. A line is released only after review. Reviewers sign their decisions with their own keys, and a live line needs two of them to approve and its furnisher admitted by two of them, on probation at first ([`docs/two-person-review.md`](docs/two-person-review.md)).
6. `pnpm file assemble` signs a subject's released lines into a file, each pointing at its CounterAudit packet's public proof, and refuses while any line is live data (`LIVE_FILES_HELD`). `pnpm file verify` checks one, and `--current` checks it still stands in the review log ([`docs/agent-file.md`](docs/agent-file.md)).

## Documents

| Document                                                                    | What it covers                                                                       |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| [`bureau-spec.md`](docs/bureau-spec.md)                                     | What the Bureau is, what a file contains, furnishers, subscribers, privacy and legal |
| [`bureau-outcome-service-phase0.md`](docs/bureau-outcome-service-phase0.md) | The decisions recorded before building the outcome service, and what is still open   |
| [`furnisher-one-pager.md`](docs/furnisher-one-pager.md)                     | The pitch and pilot terms for a business that reports outcomes                       |
| [`counteraudit-intake.md`](docs/counteraudit-intake.md)                     | Operator guide to the intake script                                                  |
| [`cross-org-intake.md`](docs/cross-org-intake.md)                           | Taking packets a furnisher sealed in its own CounterAudit organization               |
| [`evidence-verifier.md`](docs/evidence-verifier.md)                         | What the Arc testnet payment check proves, and what it does not                      |
| [`independent-payer.md`](docs/independent-payer.md)                         | What a settled payment proves, and the funding screen for a related payer            |
| [`line-states.md`](docs/line-states.md)                                     | Line states, relations between lines, and how a line is displayed                    |
| [`two-person-review.md`](docs/two-person-review.md)                         | Signed review decisions and the release rule                                         |
| [`review-log-design.md`](docs/review-log-design.md)                         | The independent review log in CounterAudit and its rules for reviewer keys           |
| [`agent-file.md`](docs/agent-file.md)                                       | What an agent's file holds, how it is signed, and how a reader checks it             |
| [`disputes.md`](docs/disputes.md)                                           | Subject disputes, the furnisher's answer, appeals and the subject's view             |
| [`key-custody.md`](docs/key-custody.md)                                     | Who holds each key and secret, and what to do when one is lost or leaks              |
| [`e2e-file-expiry.md`](docs/e2e-file-expiry.md)                             | An end-to-end run of a line expiring with its CounterAudit source                    |

## Run it locally

You need Node.js 22, pnpm 10.34.9 and, for anything that stores data, a MySQL-compatible database.

```sh
corepack enable
pnpm install --frozen-lockfile
cp .env.example .env   # then fill in the values you need
pnpm dev
```

The game needs `ANTHROPIC_API_KEY`, and the operator inbox needs `OPERATOR_PASSWORD` and `SESSION_SECRET`. [`DEPLOYMENT.md`](DEPLOYMENT.md) lists every variable.

Typecheck and run the tests (no database needed):

```sh
pnpm check
pnpm test
```

`ARC_LIVE=1 pnpm test server/evidence.test.ts` also reads real transactions from Arc testnet.

## Related projects

- [agent-bureau-furnish](https://github.com/RunTimeAdmin/agent-bureau-furnish): the signing tool for furnishers, and the home of the shared test vectors that this repository and CounterAudit both check.
- [Sigvara](https://github.com/RunTimeAdmin/Sigvara): reputation and bonds for agents over ERC-8004 on Arc testnet.
- [CounterAudit](https://counteraudit.io): sealed, hash-chained, timestamped event ingest, used here as the system of record for furnished events.

## Security

Please report vulnerabilities privately, as described in [`SECURITY.md`](SECURITY.md).

## License

[MIT](LICENSE)
