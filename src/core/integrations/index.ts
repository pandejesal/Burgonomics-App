export * as firebase from "./firebase";
export * as analyticsIntegration from "./analytics";

// Petpooja has no runtime integration module here (W8-R1-F6): every diagnostic
// read was a staff-only route, the customer client never pushes a KOT
// (`orders-no-client-pos-push`), and the singleton gateway threw at import time
// whenever VITE_PETPOOJA_ENABLED was unset — so importing `@/core` could crash
// the app. POS work is server-owned (`functions/src/modules/petpooja`).

// Razorpay has no runtime integration module here: the legacy wrapper was dead
// code (every checkout path uses `@/features/payments`). Only its types remain,
// imported directly from `./razorpay/types`.
