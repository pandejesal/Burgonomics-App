# Burgonomics Mobile — Frontend Architecture

Enterprise-grade, feature-first React 19 single-page app for the Burgonomics
customer app: a static Vite build (React 19 + TanStack Router + TanStack Query)
rendered entirely in the browser and packaged for Android and iOS by Capacitor.
This document describes only the frontend
architecture; product requirements live in the attached PRD / UX / AI
Development Guide documents.

The architecture below is FINAL for MVP. Any change requires an explicit
architecture review — feature prompts must not restructure these layers.

---

## 1. Architecture Overview

```
┌─────────────────────────────────────────────────────────────┐
│  Screens / Routes  (src/routes, src/features/*/screens)     │  ← UI
├─────────────────────────────────────────────────────────────┤
│  Feature Repositories  (src/features/<name>/repositories)   │  ← Public API of each feature
├─────────────────────────────────────────────────────────────┤
│  Feature Services      (src/features/<name>/services)       │  ← Wire-shape helpers
├─────────────────────────────────────────────────────────────┤
│  Core Network         (src/core/network)                    │  ← HTTP client, interceptors
├─────────────────────────────────────────────────────────────┤
│  Integrations         (src/core/integrations)               │  ← Firebase / Analytics adapters
└─────────────────────────────────────────────────────────────┘
```

Cross-cutting infrastructure (config, logging, analytics, feature flags,
storage, errors, domain models, DTOs, mappers) lives in `src/core/`.
Reusable UI (components, layouts, navigation, theme, hooks) lives
in `src/shared/`. Product surface area lives in `src/features/`.

## 2. Folder Structure

```
src/
├─ core/                          # Application infrastructure
│  ├─ config/                     # env.ts + appConfig (envs, timeouts, flags)
│  ├─ network/                    # HttpClient, interceptors, ApiResult envelope
│  ├─ integrations/               # Firebase / Analytics adapters (POS + payments live in features)
│  ├─ repositories/               # Base repository contract (one impl per feature)
│  ├─ services/                   # Cross-feature service primitives (audio, haptics, firebase/)
│  ├─ storage/                    # secureStorage, offlineCache
│  ├─ state/                      # App-level Zustand (appConfigStore)
│  ├─ analytics/                  # Typed event catalogue + dispatcher
│  ├─ logging/                    # Structured logger + sinks
│  ├─ featureFlags/               # Local + remote flag evaluation
│  ├─ errors/                     # AppError kinds + typed error classes
│  ├─ models/                     # Cross-cutting domain models
│  ├─ dto/                        # Wire-format DTOs
│  ├─ mappers/                    # DTO → domain-model mappers
│  ├─ constants/                  # app.ts, screens.ts
│  ├─ types/                      # Cross-cutting primitives
│  ├─ utils/                      # cn, format
│  └─ index.ts                    # Namespaced barrel
├─ shared/                        # Reusable UI
│  ├─ components/{common,error,feedback}
│  ├─ layouts/                    # AppShell, OfflineBanner
│  ├─ navigation/                 # TopBar, BottomTabBar, routes.ts (typed)
│  ├─ theme/                      # Design tokens
│  ├─ hooks/                      # useHydrated, useOnlineStatus, useDirectionalScroll, useGsapReveal, useKitchenHours, useRootHeightVar
│  ├─ a11y/                       # Accessibility hooks (roving radio group)
│  ├─ error/                      # Browser error sink
│  ├─ platform/                   # Capacitor/platform bootstrap + native guards
│  ├─ pricing/                    # Pricing engine, GST disclosure, pricing constants
│  └─ utils/                      # crypto, date, URL-safety helpers
├─ features/                      # One folder per product area
│  ├─ addresses/  ├─ auth/  ├─ cart/  ├─ checkout/  ├─ demo/
│  ├─ favorites/  ├─ fulfillment/  ├─ home/  ├─ legal/  ├─ menu/
│  ├─ notifications/  ├─ offers/  ├─ orders/  ├─ payment/  ├─ payments/
│  ├─ profile/  ├─ settings/  ├─ stores/  ├─ support/  └─ tracking/
├─ routes/                        # TanStack Router file-based routes (thin)
├─ components/ui/                 # shadcn primitives (untouched)
└─ lib/                           # framework glue (error reporting, cn)
```

Every feature folder follows the same shape:

```
features/<name>/
├─ index.ts               # Public entry point — the ONLY file other features may import
├─ repositories/          # Feature repository (the live implementation)
├─ services/              # Wire-shape helpers
├─ state/                 # Zustand stores (persisted where required)
├─ models/                # Feature domain models
├─ mappers/               # DTO ↔ model mapping (optional)
├─ hooks/                 # Feature-local hooks
├─ screens/               # Feature-local screen components (optional)
└─ utils/                 # Feature-local helpers (optional)
```

## 3. Layer Responsibilities

| Layer                | Owns                                                               | May depend on                                |
| -------------------- | ------------------------------------------------------------------ | -------------------------------------------- |
| Screens / Routes     | Rendering, routing, user interaction                               | Feature barrels, `shared/*`, `core/*`        |
| Feature repositories | Domain behaviour, caching, DTO→model, store coordination           | Feature services, `core/*`                   |
| Feature services     | Wire-shape requests, DTO parsing (never business logic)            | `core/network`, `core/errors`                |
| `core/network`       | HTTP client, interceptors, retry, timeout, error mapping           | `core/config`, `core/errors`, `core/logging` |
| `core/integrations`  | SDK adapters (Firebase, Analytics; Razorpay types only)           | `core/*` only                                |
| `core/analytics`     | Typed event catalogue + dispatcher                                 | `core/config`, `core/logging`                |
| `core/featureFlags`  | Local + remote flag rules, rollout, kill switches                  | `core/config`                                |
| `core/logging`       | Structured logger, sinks                                           | `core/config`                                |
| `core/storage`       | secureStorage, offlineCache abstractions                           | —                                            |
| `core/errors`        | AppError kinds + typed error classes                               | —                                            |
| `core/config`        | `appConfig` from `import.meta.env.VITE_*`                          | —                                            |
| `shared/*`           | Reusable UI (components, layouts, navigation, theme)               | `core/*` only                                |

## 4. Dependency Rules

These rules are enforced by convention today and by lint in a follow-up:

1. `features/<a>` MUST NOT import from `features/<b>/…` internals. Cross-
   feature collaboration goes through another feature's `index.ts` barrel.
2. `shared/*` MUST NOT import from `features/*`.
3. `core/*` MUST NOT import from `features/*` or `shared/*`.
4. UI code (`routes/`, `screens/`, `components/`) MUST NOT import
   `services/*`, `core/network`, or raw `fetch`. Use the feature repository.
5. `services/*` MUST NOT contain business logic — only wire-shape calls
   and DTO parsing.
6. Repositories are the ONLY layer allowed to call services.
7. UI code MUST NOT consume raw DTOs — repositories return domain models.
8. Route paths MUST come from `@/shared/navigation/routes` (`ROUTES`,
   `routePath()`), never inline strings — except inside `createFileRoute`
   which is generated file-based routing.
9. Configuration MUST come from `@/core/config` — never
   `import.meta.env.*` in feature or UI code.
10. Logging MUST use `@/core/logging`; analytics MUST use
    `@/core/analytics`. Direct `console.*` calls are forbidden outside
    the logger implementation itself.
11. No circular imports. Barrel imports (`@/features/<name>`) are
    preferred; deep imports are reserved for a feature's own internals.

## 5. Repository Pattern

- Every feature owns exactly one repository class + singleton
  (`authRepository`, `menuRepository`, …).
- Repositories are the single UI entry point — they compose services,
  cache via `@/core/storage`, coordinate with Zustand stores (persisted
  where the data must survive a restart: cart, checkout, pricing inputs,
  settings), and translate DTOs into domain models.
- There is exactly one implementation per repository and it talks to the
  real backend: Firestore reads/writes and `onSnapshot` streams through
  `@/core/config/firebase` (menu catalogue, stores, orders, offers), or
  the Cloud Functions API through `@/core/network/http` (payments,
  delivery quotes, account operations). A server-owned value is read,
  never invented: pricing and totals come from the backend, and a build
  without backend credentials fails closed in the config/boot guard
  instead of serving fixture data.
- There is no mock/api implementation switch to select from, and feature
  `index.ts` barrels export the live repository — UI code never branches
  on environment or build mode.

## 6. Network Architecture

`@/core/network` provides:

- `HttpClient` — request/response/error interceptors, per-request
  timeout via `AbortController`, exponential backoff retry, and
  request cancellation.
- Interceptor slots: authentication token injection, refresh handling,
  request/response logging, offline detection, request queueing.
- `mapTransportError` — maps low-level failures to typed `AppError`
  subclasses so UI code never inspects HTTP status codes directly.
- `ApiResult<T>` envelope — the uniform shape services return.

The dispatcher is the real `fetch` pipeline: `fetchWithTimeout` wraps
every request with the configured timeout and `Retry-After` handling,
`HttpClient` runs the interceptor chain (auth token, error mapping,
logging) and applies the retry/backoff policy from `appConfig.api`.
Services call it for their wire shapes; features that read Firestore
directly (menu, stores, orders, offers) go through the Firebase SDK in
`@/core/config/firebase` instead of hand-rolling a request. There is no
placeholder transport or unwired stub left to swap in.

## 7. Domain Models, DTOs, Mappers

- `core/dto` — wire-format shapes (snake_case, nullable, string
  timestamps). Feature-specific DTOs live inside the feature.
- `core/models` — cross-cutting domain models (`Paginated<T>`, `Id`,
  `Money`, `Iso8601`). Feature-specific models live inside the feature.
- `core/mappers` — cross-cutting mappers (pagination, ISO dates).
  Feature mappers (`ProductMapper`, `OrderMapper`) live inside the
  feature. UI **never** sees a DTO.

## 8. Environment Configuration

Configure per-environment values via Vite env vars. Environments
supported: `development`, `staging`, `production` (any other value normalises
to `development`).

| Variable                                                             | Purpose                            |
| -------------------------------------------------------------------- | ---------------------------------- |
| `VITE_APP_ENV`                                                       | development / staging / production |
| `VITE_APP_NAME`, `VITE_APP_VERSION`                                  | Display + telemetry                |
| `VITE_API_BASE_URL`                                                  | API root                           |
| `VITE_API_TIMEOUT_MS`                                                | Per-request timeout                |
| `VITE_API_RETRY_ATTEMPTS`                                            | Retry count                        |
| `VITE_API_RETRY_BACKOFF_MS`                                          | Retry backoff base                 |
| `VITE_FF_*`                                                          | Feature flags                      |
| `VITE_ANALYTICS_ENABLED`, `VITE_ANALYTICS_WRITE_KEY`                 | Analytics                          |
| `VITE_PUSH_ENABLED`, `VITE_PUSH_VAPID_PUBLIC_KEY`                    | Push                               |
| `VITE_RAZORPAY_KEY_ID`, `VITE_PETPOOJA_ENABLED`                      | Integrations                       |

Only publishable / non-secret values belong in env vars. Secrets stay
in backend infrastructure.

## 9. Logging

`@/core/logging` exports a `logger` singleton with `debug / info /
warn / error / critical`. Sinks are pluggable: the console sink ships
enabled in development; Sentry / Crashlytics / backend ingest sinks
register in a later prompt via `logger.addSink(...)`. Feature and
infrastructure code MUST use the logger — never `console.*` directly.

## 10. Analytics

`@/core/analytics` exposes:

- `AnalyticsEvent` — discriminated union covering every product event
  (App Opened, Login Started/Success, Store Selected, Menu Viewed,
  Product Viewed, Product Customized, Add/Remove From Cart, Checkout
  Started, Payment Success/Failed, Order Placed/Cancelled/Delivered,
  Profile Updated).
- `AnalyticsProvider` — the interface a real provider implements
  (Segment / GA4 / Amplitude / custom). Registered at bootstrap via
  `analytics.setProvider(...)`.
- `analytics.track(event)` / `identify(userId, traits)` /
  `reset()` — the only surface features call. Events fired before a
  provider is registered buffer in-memory and flush on registration.

## 11. Feature Flags

`@/core/featureFlags` supports local defaults (seeded from
`appConfig.featureFlags`), local overrides, remote sync (placeholder),
percentage rollout, kill switches (`kill_switch_orders`,
`kill_switch_payments`), store-scoped flags, and A/B variant
assignment. Flag keys are typed (`FlagKey`) so misspellings fail at
compile time.

## 12. Typed Navigation

`@/shared/navigation/routes` exports `ROUTES` (route path constants,
seeded from `core/constants/screens`), `RoutePath` / `RouteId`, and
`routePath(path, params)` for `$param` substitution. The bottom-tab items live
in `BottomTabBar`. Feature code must import from this module rather than
hardcoding path strings.

## 13. Error System

`@/core/errors` provides:

- `AppErrorKind` union — `NETWORK`, `OFFLINE`, `UNAUTHORIZED`,
  `MAINTENANCE`, `SESSION_EXPIRED`, `NOT_FOUND`, `UNKNOWN`.
- Typed classes: `AuthenticationError`, `SessionExpiredError`,
  `NetworkError`, `OfflineError`, `TimeoutError`, `ValidationError`,
  `ServerError`, `MaintenanceError`, `NotFoundError`, `UnknownError`.
- `toAppError(err)` + copy map for consistent UI feedback (used by
  `shared/components/feedback/ErrorState`).

Transport failures pass through `mapTransportError` in the network
layer — features and UI never inspect HTTP internals.

## 14. Public Feature APIs

Every feature exposes exactly one public entry point:
`src/features/<name>/index.ts`. Other features and screens may import
ONLY from this barrel. Deep imports into another feature's
`services/`, `state/`, `hooks/`, or `screens/` are forbidden.

## 15. Adding a New Feature

1. `src/features/<name>/{screens,repositories,services,state,models,mappers,hooks}`.
2. Define DTOs (`services/*.dto.ts` or `dto/`), domain models
   (`models/`), and mappers (`mappers/`).
3. Add `services/<name>Service.ts` returning `ApiResult<T>` envelopes
   from `@/core/network/http`.
4. Add `repositories/<Name>Repository.ts` wrapping the service (or the
   Firestore reads) and returning domain models. One live implementation
   — there is no placeholder variant to keep in sync.
5. Add feature-owned state in `state/<name>Store.ts` (Zustand + persist
   where required, with `skipHydration: true` so the persisted snapshot
   hydrates after the first paint instead of during module evaluation).
6. Re-export the repository (and any public state) from
   `src/features/<name>/index.ts`.
7. Add screen files under `src/routes/` and reference the route in
   `@/shared/navigation/routes`.
8. Wire analytics events through `@/core/analytics`, logs through
   `@/core/logging`, flags through `@/core/featureFlags`.

## 16. Coding Standards

- TypeScript strict mode. No `any` unless justified in a comment.
- Barrel imports (`@/features/menu`, `@/core/network`) preferred over
  deep imports.
- No inline `import.meta.env.*`, no inline `console.*`, no inline
  route strings — use `@/core/config`, `@/core/logging`,
  `@/shared/navigation/routes`.
- Repositories return domain models. Services return `ApiResult<DTO>`.
- Every user-observable moment fires a typed analytics event.
- Every catchable failure surfaces as a typed `AppError` subclass.

## 17. Verification & Production Release Readiness

Unit and component suites live under `tests/` and beside their sources as
`*.test.ts(x)`. `npm test` is the only source of truth for what is collected and
how many tests that is — this document deliberately pins no count, because a
hardcoded total drifts on the first added test. Representative areas:

- **Pricing & cart calculations**: `tests/pricing/gst-exclusive-parity.test.ts`, `tests/cart-validate-min-order.test.ts`, `tests/cart-promo-recheck-server.test.ts`
- **3-Way fulfillment & geofencing**: `tests/service-area.test.ts`, `tests/stores-nearest.test.ts`, `tests/checkout/delivery-quote.test.ts`
- **Menu catalog & customizer**: `src/features/menu/components/MenuCategorySection.edge-cases.test.tsx`, `src/features/menu/components/ProductCustomizerModal.test.tsx`
- **Payments & Razorpay**: `tests/payments/payments-flow.test.ts`, `tests/server-payment-truth-guards.test.ts`, `src/routes/payment.test.tsx`
- **Orders & tracking**: `src/routes/orders.$orderId.track.test.tsx`, `tests/order-status.test.ts`, `tests/tracking-state-truth.test.ts`
- **Client-trust & boot guards**: `tests/csp-no-inline-scripts.test.ts`, `tests/orders-no-client-pos-push.test.ts`, `tests/ci/customer-unit-rules-split.workflow.test.mjs`

```bash
# Unit & component suites: the package script decides what runs
npm test

# Static type checks: app, co-located tests, scripts tooling, emulator helpers
npx tsc --noEmit
npx tsc -p tsconfig.test.json --noEmit
npx tsc -p tsconfig.scripts.json --noEmit
npx tsc -p tests/emulator/tsconfig.json --noEmit

# Mobile artifact, credential-free: staging compile + boot-budget gate
npm run build:mobile:staging
npm run test:budget:mobile

# Production release build only: `npm run build:mobile` is fail-closed and
# needs the live release environment (scripts/release-config.ts).
```

### Executive demo presentation (generated locally, not tracked)

`BURGONOMICS_Executive_Demo_Presentation.pptx` is a local artifact, not a
committed binary. `.gitignore` ignores `*.pptx`, so a generated deck can never be
committed, and `.gitattributes` marks it binary so a local copy is never
line-ending-normalised. Regenerate it from the reviewed script:

```bash
python scripts/generate_presentation.py
```

The generator writes the deck at the repository root (it resolves the output
from its own location, and refuses to write outside the repository). It needs
Python with `python-pptx` installed; the deck is not part of the build or of
`npm test`.

### Native App Store & Play Store Release

The release inputs shipped in this clone are documented in
[`NATIVE-RELEASE.md`](NATIVE-RELEASE.md) (store association, signing inputs) and
[`MAC_INSTRUCTIONS.txt`](MAC_INSTRUCTIONS.txt) (Mac build / archive / IPA
export). The full publication walkthrough lives in the parent Burgonomics
workspace:

**Workspace-level only (not in this clone)** — these files sit beside this
checkout, in the monorepo parent, so a standalone `git clone` of the customer app
cannot resolve them. They are plain paths, not links, on purpose:

- `../RELEASE_AND_INTEGRATION_GUIDE.md` — end-to-end release and integration guide
- `../STORE_SUBMISSION_GUIDE.md` — App Store / Play Store submission guide

The release facts that must hold regardless of which guide you follow:

- **Package / Bundle ID**: `com.burgonomics`
- **Android Release AAB** (one command per line; this workspace is Windows
  PowerShell 5.1, which has no `&&` and runs the `.bat` wrapper, not the POSIX
  `gradlew` script):

  ```powershell
  npm run build:mobile
  npx cap sync android
  node scripts/apply-android-origin.mjs
  cd android
  .\gradlew.bat bundleRelease
  ```

- **iOS Xcode Archive**: Run `./mac-build.sh` on macOS and upload via TestFlight / App Store Connect.
