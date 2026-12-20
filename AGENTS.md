# BURGONOMICS — Customer App Layer 0 Entrypoint

This application follows the **Interpretable Context Methodology (ICM)** (arXiv:2603.16021v2).

## In this repository

These documents ship with this clone and resolve from its root:

- [README.md](README.md) — frontend architecture, layer rules, verification commands
- [NATIVE-RELEASE.md](NATIVE-RELEASE.md) — native release inputs, secrets and store association
- [MAC_INSTRUCTIONS.txt](MAC_INSTRUCTIONS.txt) — Mac build / archive / IPA export guide
- [docs/customer-dependency-policy.md](docs/customer-dependency-policy.md) — dependency and toolchain policy

## Workspace-level only (not in this clone)

The parent Burgonomics workspace — the checkout that contains
`burgonomics-foundation-core/` — holds the factory-level documentation. It is
**not** part of this repository, so a standalone `git clone` of the customer app
cannot resolve those targets. They are listed as plain paths, not links, on
purpose:

- `../GEMINI.md` — global agent identity and rules
- `../CONTEXT.md` — task router and stage index (Layer 1)
- `../_config/` — global factory configuration (Layer 3)
- `../references/` — domain reference specs (Layer 3)
- `../stages/` — stages and working artifacts (Layer 2 & 4)

---

## 🚦 Mandatory Verification Gate

One command per line: this workspace runs on Windows PowerShell 5.1, which has no
`&&`. Stop on the first non-zero exit — a failing first command must never be
masked by a later one.

```bash
# Type programs: the app (src/**), the co-located test suites, the tsx-run
# scripts and the emulator lane helpers
npx tsc -p tsconfig.json --noEmit
npx tsc -p tsconfig.test.json --noEmit
npx tsc -p tsconfig.scripts.json --noEmit
npx tsc -p tests/emulator/tsconfig.json --noEmit

# Lint, then the unit/component suites (tests/rules needs the emulator: npm run test:rules)
npm run lint
npm test

# Release-tooling, workflow-contract and python static guards (the CI web job
# runs the same suites; on Windows use `python` if `python3` is not on PATH)
node --test "scripts/*.test.cjs" "scripts/*.test.mjs"
node --test "tests/ci/*.workflow.test.mjs"
python3 -m unittest discover -s scripts -p "test_*.py"

# Committed legal pages must match the legal source; --check writes nothing
npx tsx scripts/render-legal-html.ts --check

# Staging build: the CI compile gate. A production build is fail-closed and
# needs live release env (scripts/release-config.ts), so it cannot run here.
# CI runs the web dist/ boot budget (node scripts/check-boot-budget.mjs) right
# after this staging build.
npm run build -- --mode staging
npm run test:budget

# Mobile artifact the Android CI job packages: staging compile + boot budget
# (ci.yml runs the same two steps before cap sync android).
npm run build:mobile:staging
npm run test:budget:mobile
```
