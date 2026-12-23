/**
 * useOrderTracking — subscribe to repository-driven tracking updates
 * for a single order. Screens never manage timers themselves; the
 * repository owns the transport (polling today, WS/push tomorrow).
 *
 * Account-scoped: every piece of local state is stamped with the
 * (uid, orderId) that produced it and is only read back for the same pair.
 * On a shared device an in-place account switch therefore hides the previous
 * account's snapshot and error in the same render, and restarts the
 * subscription for the new identity (repository reads are uid-scoped
 * server-side).
 */
import * as React from "react";
import type { OrderTrackingSnapshot } from "@/features/orders/models";
import { orderRepository } from "@/features/orders/repositories/OrderRepository";

export type TrackingUiState =
  | { status: "loading"; snapshot: null; error: null }
  | { status: "tracking"; snapshot: OrderTrackingSnapshot; error: null }
  | { status: "refreshing"; snapshot: OrderTrackingSnapshot; error: null }
  | { status: "completed"; snapshot: OrderTrackingSnapshot; error: null }
  | { status: "cancelled"; snapshot: OrderTrackingSnapshot; error: null }
  | { status: "error"; snapshot: OrderTrackingSnapshot | null; error: string }
  | { status: "offline"; snapshot: OrderTrackingSnapshot | null; error: null };

export interface UseOrderTrackingOptions {
  intervalMs?: number;
  /**
   * Authenticated uid this subscription belongs to. A change while mounted
   * drops the previous identity's snapshot/error and re-subscribes for the
   * new account instead of carrying one session's tracking into another.
   */
  uid?: string | null;
}

const LOADING_TRACKING: TrackingUiState = { status: "loading", snapshot: null, error: null };

/** Terminal kinds map to their UI states; everything else is live tracking. */
function liveStateFor(snap: OrderTrackingSnapshot): TrackingUiState {
  // A FAILED fresh read is not live tracking: keep the last known snapshot but
  // show the offline/stale state (the old code flipped back to "tracking" and
  // hid the staleness banner on the next cached "success").
  const terminal =
    snap.status?.kind === "cancelled" || snap.status?.kind === "failed" || snap.status?.terminal;
  if (snap.refreshFailed && !terminal) {
    return { status: "offline", snapshot: snap, error: null };
  }
  return {
    status:
      snap.status?.kind === "cancelled" || snap.status?.kind === "failed"
        ? "cancelled"
        : snap.status?.terminal
          ? "completed"
          : "tracking",
    snapshot: snap,
    error: null,
  };
}

interface TrackingScope {
  uid: string | null;
  orderId: string | null | undefined;
  state: TrackingUiState;
}

export function useOrderTracking(
  orderId: string | null | undefined,
  opts: UseOrderTrackingOptions = {},
) {
  const uid = opts.uid ?? null;
  const [scope, setScope] = React.useState<TrackingScope>({
    uid,
    orderId,
    state: LOADING_TRACKING,
  });

  // Read only state that belongs to the SAME identity and order: on the render
  // that first observes a switch this is the loading state, never the previous
  // account's snapshot, even before the effect below restarts the transport.
  const state = scope.uid === uid && scope.orderId === orderId ? scope.state : LOADING_TRACKING;

  React.useEffect(() => {
    if (!orderId) return;
    setScope({ uid, orderId, state: LOADING_TRACKING });

    const sub = orderRepository.subscribeTracking(
      orderId,
      (snap) => {
        setScope({ uid, orderId, state: liveStateFor(snap) });
      },
      {
        intervalMs: opts.intervalMs,
        onError: (e) => {
          setScope((prev) => ({
            ...prev,
            state: { status: "error", snapshot: prev.state.snapshot, error: e.message },
          }));
        },
      },
    );

    // React to network status changes so the UI can show offline state.
    // A network blip must never rewrite a terminal state: once the order is
    // completed/cancelled, going offline keeps that truth with its snapshot.
    const goOffline = () =>
      setScope((prev) => ({
        ...prev,
        state:
          prev.state.status === "completed" || prev.state.status === "cancelled"
            ? prev.state
            : { status: "offline", snapshot: prev.state.snapshot, error: null },
      }));
    const goOnline = () => void sub.refresh();
    if (typeof window !== "undefined") {
      window.addEventListener("offline", goOffline);
      window.addEventListener("online", goOnline);
    }

    return () => {
      sub.stop();
      if (typeof window !== "undefined") {
        window.removeEventListener("offline", goOffline);
        window.removeEventListener("online", goOnline);
      }
    };
  }, [orderId, uid, opts.intervalMs]);

  const refresh = React.useCallback(async () => {
    if (!orderId) return;
    setScope((prev) => ({
      ...prev,
      state: prev.state.snapshot
        ? { status: "refreshing", snapshot: prev.state.snapshot, error: null }
        : prev.state,
    }));
    try {
      const res = await orderRepository.getTracking(orderId);
      if (res.success && res.data) {
        setScope({ uid, orderId, state: liveStateFor(res.data) });
      } else if (res.success && !res.data) {
        // Order not (or no longer) visible to this account: an honest
        // terminal state, not an endless spinner to keep re-refreshing.
        setScope((prev) => ({
          ...prev,
          state: {
            status: "error",
            snapshot: prev.state.snapshot,
            error: "Order not found.",
          },
        }));
      } else if (!res.success) {
        setScope((prev) => ({
          ...prev,
          state: {
            status: "error",
            snapshot: prev.state.snapshot,
            error: res.error.message,
          },
        }));
      }
    } catch (err) {
      // A thrown rejection must surface as an error state (with retry),
      // never leave the hook stuck in "refreshing".
      setScope((prev) => ({
        ...prev,
        state: {
          status: "error",
          snapshot: prev.state.snapshot,
          error: err instanceof Error ? err.message : "Could not refresh tracking.",
        },
      }));
    }
  }, [orderId, uid]);

  return { ...state, refresh } as const;
}
