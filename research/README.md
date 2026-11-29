# Research experiments

Experiments for the paper comparing four ways of trusting a marksheet signature:

| Design | Idea |
| --- | --- |
| 0 | Central registry (the original EduVault): check the signature with whatever key the registry returns |
| A | Colleges hold their own keys, an offline root key certifies them, EduBridge pins known keys |
| B | A + an append-only Merkle transparency log, witnessed by EduBridge |
| C | B + the log root anchored on a blockchain (fork and backdating checks) |

## Run

```bash
npm run research          # full run, a few minutes
npm run research -- quick # smaller, for a fast check
```

Results go to `research/results/`: **REPORT.md** (tables for the paper) and the raw CSV / JSON files.

## What is measured

1. **Security** (`security.ts`, `lib/scenarios.ts`): 4 honest cases and 16 attacks, each run against all four designs. The
   simulated EduVault (`lib/world.ts`) signs, certifies, logs and anchors for real; the checks are EduBridge's own code
   (`apps/edubridge-api/src/modules/eduvault`), loaded directly, so the results describe the real system.
2. **Speed** (`perf.ts`): Ed25519 and SHA-256 timings, and Merkle proof size and time from 100 to 100,000 log entries,
   with and without EduVault's sub-tree cache.
3. **Cost** (`apps/chain/scripts/bench-gas.js`): exact gas on the EVM for anchoring, compared with the common design that
   stores every marksheet on chain (`apps/chain/contracts/bench/NaivePerDocument.sol`).

## Adding a scenario

Add an entry to `SCENARIOS` in `lib/scenarios.ts`: build a `World`, optionally verify an honest marksheet first (`prior`),
change the world the way the attacker could (`after`), and return the marksheet the attacker presents.
