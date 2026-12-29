/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { razorpayAdapter, type RazorpayHandlers } from "./razorpayAdapter";

const MARKER_KEY = "burg.rzp.openModal";

interface FakeRzpInstance {
  options: Record<string, any>;
  open: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
  events: Record<string, (payload: unknown) => void>;
}

const instances: FakeRzpInstance[] = [];

function FakeRazorpay(this: any, options: Record<string, unknown>) {
  const events: Record<string, (payload: unknown) => void> = {};
  const inst: FakeRzpInstance = {
    options,
    open: vi.fn(),
    close: vi.fn(),
    on: vi.fn((event: string, cb: (payload: unknown) => void) => {
      events[event] = cb;
    }),
    events,
  };
  instances.push(inst);
  return inst;
}

const order = {
  orderId: "order_ABCDEFGHIJKLMN",
  razorpayOrderId: "order_ABCDEFGHIJKLMN",
  keyId: "rzp_test_key_bridge_stall",
  amount: 199,
  amountPaise: 19900,
  currency: "INR",
  receipt: "rcpt_bridge_1",
} as any;

let visibility = "visible";
let removeListenerSpy: ReturnType<typeof vi.spyOn>;

function setVisibility(state: "hidden" | "visible") {
  visibility = state;
  document.dispatchEvent(new Event("visibilitychange"));
}

function makeHandlers() {
  return {
    onSuccess: vi.fn(),
    onFailure: vi.fn(),
    onCancel: vi.fn(),
    onBridgeStalled: vi.fn(),
  } satisfies RazorpayHandlers;
}

describe("razorpayAdapter real-checkout UPI bridge stall + late signature safety", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    // Exercise the REAL modal path (skip the DEV simulated success envelope).
    vi.stubEnv("DEV", false);
    visibility = "visible";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibility,
    });
    sessionStorage.clear();
    instances.length = 0;
    (window as unknown as { Razorpay?: unknown }).Razorpay = FakeRazorpay;
    removeListenerSpy = vi.spyOn(document, "removeEventListener");
    await razorpayAdapter.initialize({ order });
  });

  afterEach(() => {
    removeListenerSpy.mockRestore();
    delete (window as unknown as { Razorpay?: unknown }).Razorpay;
    delete (document as unknown as { visibilityState?: unknown }).visibilityState;
    sessionStorage.clear();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it("(a) UPI app switch >=3s hidden + 8s visible grace fires onBridgeStalled ONCE, never closes modal, and still delivers a late signed handler", async () => {
    const handlers = makeHandlers();
    await razorpayAdapter.openCheckout(handlers, "upi");

    const rzp = instances[0]!;
    expect(rzp.open).toHaveBeenCalledTimes(1);
    // Pre-open OS-kill breadcrumb written before open.
    const marker = JSON.parse(sessionStorage.getItem(MARKER_KEY) ?? "null");
    expect(marker).toMatchObject({ gatewayOrderId: "order_ABCDEFGHIJKLMN" });
    expect(typeof marker.at).toBe("number");

    setVisibility("hidden");
    vi.advanceTimersByTime(4_000);
    setVisibility("visible");

    vi.advanceTimersByTime(7_999);
    expect(handlers.onBridgeStalled).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(handlers.onBridgeStalled).toHaveBeenCalledTimes(1);
    // Never closes the modal forcibly, never cancels/fails on stall.
    expect(rzp.close).not.toHaveBeenCalled();
    expect(handlers.onCancel).not.toHaveBeenCalled();
    expect(handlers.onFailure).not.toHaveBeenCalled();

    // Later absolute timeout or visibility churn cannot fire a second stall.
    vi.advanceTimersByTime(200_000);
    setVisibility("hidden");
    vi.advanceTimersByTime(10_000);
    setVisibility("visible");
    vi.advanceTimersByTime(10_000);
    expect(handlers.onBridgeStalled).toHaveBeenCalledTimes(1);

    // LATE genuine callback with razorpay_signature MUST still reach onSuccess.
    const handler = rzp.options.handler as (resp: Record<string, unknown>) => void;
    handler({
      razorpay_order_id: "order_ABCDEFGHIJKLMN",
      razorpay_payment_id: "pay_late_bridge_1",
      razorpay_signature: "sig_valid_late_123",
    });

    expect(handlers.onSuccess).toHaveBeenCalledTimes(1);
    expect(handlers.onSuccess).toHaveBeenCalledWith(
      expect.objectContaining({
        orderId: "order_ABCDEFGHIJKLMN",
        paymentId: "pay_late_bridge_1",
        signature: "sig_valid_late_123",
      }),
    );
    expect(handlers.onBridgeStalled).toHaveBeenCalledTimes(1);
    // Marker removed on first settle; duplicate handler + trailing ondismiss ignored.
    expect(sessionStorage.getItem(MARKER_KEY)).toBeNull();
    handler({
      razorpay_order_id: "order_ABCDEFGHIJKLMN",
      razorpay_payment_id: "pay_late_bridge_1",
      razorpay_signature: "sig_valid_late_123",
    });
    (rzp.options.modal as { ondismiss: () => void }).ondismiss();
    expect(handlers.onSuccess).toHaveBeenCalledTimes(1);
    expect(handlers.onCancel).not.toHaveBeenCalled();
    expect(handlers.onBridgeStalled).toHaveBeenCalledTimes(1);
    expect(removeListenerSpy).toHaveBeenCalledWith("visibilitychange", expect.any(Function));
  });

  it("does NOT stall on a short app switch (<3s hidden)", async () => {
    const handlers = makeHandlers();
    await razorpayAdapter.openCheckout(handlers, "upi");
    const rzp = instances[0]!;

    setVisibility("hidden");
    vi.advanceTimersByTime(1_000);
    setVisibility("visible");
    vi.advanceTimersByTime(30_000);

    expect(handlers.onBridgeStalled).not.toHaveBeenCalled();

    (rzp.options.modal as { ondismiss: () => void }).ondismiss();
    expect(handlers.onCancel).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem(MARKER_KEY)).toBeNull();
  });

  it("(b) fires onBridgeStalled at absolute 180s with no callback even without app switch", async () => {
    const handlers = makeHandlers();
    await razorpayAdapter.openCheckout(handlers, "upi");

    vi.advanceTimersByTime(179_999);
    expect(handlers.onBridgeStalled).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(handlers.onBridgeStalled).toHaveBeenCalledTimes(1);
  });

  it("cleans up timers + visibility listener and marker on payment.failed without firing stall or onCancel", async () => {
    const handlers = makeHandlers();
    await razorpayAdapter.openCheckout(handlers, "upi");
    const rzp = instances[0]!;

    rzp.events["payment.failed"]?.({
      error: { code: "BAD_REQUEST_ERROR", description: "card error" },
    });
    expect(handlers.onFailure).toHaveBeenCalledTimes(1);
    expect(handlers.onFailure).toHaveBeenCalledWith(
      expect.objectContaining({ code: "BAD_REQUEST_ERROR" }),
    );
    expect(sessionStorage.getItem(MARKER_KEY)).toBeNull();
    expect(removeListenerSpy).toHaveBeenCalledWith("visibilitychange", expect.any(Function));

    // Razorpay dismisses after payment.failed — must not downgrade to onCancel.
    (rzp.options.modal as { ondismiss: () => void }).ondismiss();
    expect(handlers.onCancel).not.toHaveBeenCalled();

    vi.advanceTimersByTime(300_000);
    setVisibility("hidden");
    vi.advanceTimersByTime(10_000);
    setVisibility("visible");
    vi.advanceTimersByTime(10_000);
    expect(handlers.onBridgeStalled).not.toHaveBeenCalled();
  });

  it("cleans up timers and marker on first settle via ondismiss", async () => {
    const handlers = makeHandlers();
    await razorpayAdapter.openCheckout(handlers, "upi");
    const rzp = instances[0]!;
    expect(sessionStorage.getItem(MARKER_KEY)).not.toBeNull();

    (rzp.options.modal as { ondismiss: () => void }).ondismiss();
    expect(handlers.onCancel).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem(MARKER_KEY)).toBeNull();

    vi.advanceTimersByTime(300_000);
    expect(handlers.onBridgeStalled).not.toHaveBeenCalled();
    expect(handlers.onCancel).toHaveBeenCalledTimes(1);
  });
});
