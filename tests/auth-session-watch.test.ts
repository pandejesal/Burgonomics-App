// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * C10 (session 20261129, customer-logic + cross-cutting verification): a dead
 * Firebase session must be visible without a reload.
 *
 * There was no app-lifetime `onAuthStateChanged`/`onIdTokenChanged` subscriber,
 * so a revoked refresh token or a disabled account left the store
 * `authenticated`: protected routes kept rendering the previous customer's
 * data and every request failed with generic network wording. `sessionWatch`
 * installs one listener that expires the session locally.
 *
 * Pinned here:
 *  - a null for the uid the store holds expires it (`session_expired`, tokens
 *    and user cleared, persisted session gone);
 *  - the expiry is idempotent (a second null is a no-op);
 *  - a null for a DIFFERENT uid than the store holds is ignored, so a stale
 *    callback cannot clobber a newer login;
 *  - the initial null Firebase emits while nothing is signed in changes nothing.
 */
const authMock = vi.hoisted(() => {
  const state: {
    callback: ((u: { uid: string } | null) => void) | null;
    subscribeCalls: number;
  } = { callback: null, subscribeCalls: 0 };
  const auth = {
    currentUser: null as { uid: string } | null,
    onIdTokenChanged: (cb: (u: { uid: string } | null) => void) => {
      state.subscribeCalls += 1;
      state.callback = cb;
      return () => {
        state.callback = null;
      };
    },
  };
  return { state, auth };
});

vi.mock("../src/core/config/firebase", () => ({ auth: authMock.auth, db: {} }));

import { useAuthStore } from "../src/features/auth/state/authStore";
import {
  __resetSessionWatchForTests,
  watchAuthSession,
} from "../src/features/auth/state/sessionWatch";

const USER_A = { id: "uid_a", phone: "+919820000001", name: "A" };
const USER_B = { id: "uid_b", phone: "+919820000002", name: "B" };

function signInAs(user: { id: string; phone: string; name?: string }) {
  authMock.state.callback?.(user);
  useAuthStore.setState({
    status: "authenticated",
    user: { id: user.id, phone: user.phone },
    accessToken: "access-token",
    refreshToken: "refresh-token",
    isBootstrapped: true,
  });
}

beforeEach(() => {
  authMock.state.callback = null;
  authMock.state.subscribeCalls = 0;
  __resetSessionWatchForTests();
  useAuthStore.setState({
    status: "idle",
    user: null,
    accessToken: null,
    refreshToken: null,
    isBootstrapped: false,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("sessionWatch expires a dead Firebase session (C10)", () => {
  it("installs exactly one listener and keeps it alive", () => {
    watchAuthSession();
    watchAuthSession();
    expect(authMock.state.subscribeCalls).toBe(1);
    expect(authMock.state.callback).toBeTypeOf("function");
  });

  it("expires the session when Firebase reports the live user gone", async () => {
    watchAuthSession();
    signInAs(USER_A);

    authMock.state.callback?.(null);
    // expireSession is async (it awaits the storage clear).
    await vi.waitFor(() => {
      expect(useAuthStore.getState().status).toBe("session_expired");
    });
    const after = useAuthStore.getState();
    expect(after.user).toBeNull();
    expect(after.accessToken).toBeNull();
    expect(after.refreshToken).toBeNull();
  });

  it("is idempotent: a second null changes nothing and does not throw", async () => {
    watchAuthSession();
    signInAs(USER_A);

    authMock.state.callback?.(null);
    await vi.waitFor(() => {
      expect(useAuthStore.getState().status).toBe("session_expired");
    });
    const expiredAt = useAuthStore.getState();
    authMock.state.callback?.(null);
    expect(useAuthStore.getState().status).toBe(expiredAt.status);
    expect(useAuthStore.getState().user).toBeNull();
  });

  it("ignores a stale null for a session newer than the one Firebase lost", async () => {
    watchAuthSession();
    // Firebase last reported A live...
    signInAs(USER_A);
    // ...then A signed out and B signed in, and a queued null arrives late.
    useAuthStore.setState({
      status: "authenticated",
      user: { id: USER_B.id, phone: USER_B.phone },
      accessToken: "access-token-b",
      refreshToken: "refresh-token-b",
    });

    authMock.state.callback?.(null);
    await Promise.resolve();
    expect(useAuthStore.getState().status).toBe("authenticated");
    expect(useAuthStore.getState().user?.id).toBe(USER_B.id);
  });

  it("does nothing on the initial null when no session is signed in", () => {
    watchAuthSession();
    authMock.state.callback?.(null);
    expect(useAuthStore.getState().status).toBe("idle");
  });
});
