# tests/playwright — how to run these suites

`@playwright/test` is declared as a devDependency (`1.63.0`) of this app. Every
config here has a non-default name, so plain `npx playwright test` never
auto-discovers one by accident: name the config explicitly. Run every command
**from this app's directory**.

## Suite inventory (glob-verified: `tests/playwright/*config.ts`)

| Config                                    | Spec                            | Needs a server?                                                                               |
| ----------------------------------------- | ------------------------------- | --------------------------------------------------------------------------------------------- |
| `playwright.sticky-scroll.config.ts`      | `sticky-scrollport.spec.ts`     | **Yes** — a served build via `UI_BASE_URL`                                                    |
| `playwright.directional-scroll.config.ts` | `ui-directional-scroll.spec.ts` | No — offline `file://` fixture, real Chromium touch                                           |
| `ui-a11y-gestures.config.ts`              | `ui-a11y-gestures.spec.ts`      | No for the fixture — offline `file://`; the served route block runs when `UI_BASE_URL` is set |
| `playwright.appbutton.config.ts`          | `app-button-submit.spec.ts`     | No — harness is bundled at test time                                                          |

The inventory is guarded by `scripts/validate-release-pipeline.test.cjs`: every
`*config.ts` on disk must appear here with the spec its `testMatch` names, and a
stale config name in this file fails the guard.

## CI wiring

`.github/workflows/ci.yml` job `playwright` runs every suite in this directory
on each push/PR: it builds the staging web artifact, serves it with
`vite preview` on `127.0.0.1:5194`, then runs the sticky gate with `UI_BASE_URL`,
`UI_GATE_REQUIRED=1` and `CI=1`, and the three offline configs on Chromium. The
served run is checked against the JSON summary
(`scripts/check-playwright-summary.mjs`): at least seven tests must execute, and
the only allowed skip is the documented data-dependent `/search` 375 leg. A
missing `UI_BASE_URL` fails the suite, it never skips it.

## Commands

### Sticky-scrollport gate (served build)

```powershell
$env:UI_BASE_URL = "http://127.0.0.1:5194"
npm run test:sticky
npm run test:sticky:types      # type-checks this config + spec
Remove-Item Env:\UI_BASE_URL
```

Gate semantics:

- With `UI_BASE_URL` set, the suite measures a served build and fails on real
  geometry regressions.
- **Without** `UI_BASE_URL`, a local run is an explicitly labelled **skip**
  (`LOCAL OPTIONAL SKIP`, never a pass).
- With `CI=1` or `UI_GATE_REQUIRED=1` and no `UI_BASE_URL`, the suite **fails
  hard** (missing URL must not skip a required gate).
- A blank page fails; a content-bearing short `/search` at 375 is an explicit
  data-dependent skip, and the 375 proof is carried by `/privacy`.

### Directional-scroll fixture (offline, no `UI_BASE_URL`)

```powershell
# Category-rail swipe fixture: bundles the shipped useDirectionalScroll hook
# and drives it over file:// with Chromium's real touch pipeline.
npx --no-install playwright test -c tests/playwright/playwright.directional-scroll.config.ts
```

This suite needs **no server and no `UI_BASE_URL`**; the page fixture is
synthetic but the hook under test is the shipped module. There is no
public-route/`UI_BASE_URL` variant for this config in the current tree. It does
not skip on its own; a failure is a failure.

### Gesture / a11y fixture (offline, no `UI_BASE_URL`)

```powershell
# Bundles the shipped gesture surface and drives it over file:// with Chromium
# touch events (390x844, mobile emulation, service workers blocked).
npx --no-install playwright test -c tests/playwright/ui-a11y-gestures.config.ts
```

Self-contained for the offline fixture tests, which always run: no dev server,
no Firebase env, no ports. The served public-route block is optional locally
(it skips without `UI_BASE_URL`) and mandatory in CI, where an unset
`UI_BASE_URL` throws instead of skipping. A failure in either block is a
failure.

### AppButton native submit contract (offline)

```powershell
# Builds the harness from app-button-harness.tsx at test time.
npx --no-install playwright test -c tests/playwright/playwright.appbutton.config.ts
```

## Notes

- The AppButton harness is compiled from `app-button-harness.tsx` and
  `app-button-harness.template.html` into `%TEMP%` on every run. The committed
  `app-button-harness.html` is the generated output of `build-harness.mjs`: the
  suite never reads it, so do not edit it by hand or treat it as the source.
  Change the `.tsx`/template instead, and regenerate only when you want a static
  page for manual inspection.
- The fallback leg of the sticky suite serves the same build with its
  `@supports (overflow: clip)` block removed. That is a Chromium syntax-branch
  simulation, **not** an iOS 15 / Safari 15 device proof. The fulfill path
  deletes `content-encoding`/`content-length` so a compressed static server
  cannot mislabel the replacement body; this is a portability guard, not a
  claim that a failure was observed.
- `test-results/` and `playwright-report/` are runner output and are ignored by
  this repo's `.gitignore`; evidence hashes/screenshots belong outside the repo.
- These Playwright files are outside the app `tsconfig.json`; the sticky gate's
  config + spec are type-checked by `tests/playwright/tsconfig.browser-tests.json`
  via `npm run test:sticky:types`.
