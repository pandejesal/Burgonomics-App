// @vitest-environment jsdom
/**
 * PaymentMethodList — selection edge cases (fresh hunt).
 *
 * Defect 1: `disabled` (route busy) froze nothing — the offline force-switch
 * and the stale-cash correction both called `onChange` while disabled, so
 * the tender could flip mid-payment. Selection must freeze while disabled
 * and apply the pending correction when it lifts.
 *
 * Defect 2: clicking the blocked online option while connectivity is merely
 * UNCONFIRMED toasted "Offline Mode" — claiming offline before the plugin
 * answered, contradicting the honest-copy rule the option text follows.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const toastWarning = vi.hoisted(() => vi.fn());
const toastError = vi.hoisted(() => vi.fn());
vi.mock("sonner", () => ({
  toast: { warning: toastWarning, error: toastError, success: vi.fn(), info: vi.fn() },
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function setNative(native: boolean): void {
  (window as unknown as { Capacitor?: unknown }).Capacitor = {
    isNativePlatform: () => native,
    getPlatform: () => (native ? "android" : "web"),
  };
}

async function load() {
  vi.resetModules();
  const { useAppConfig } = await import("@/core/state/appConfigStore");
  const { PaymentMethodList } = await import("./PaymentMethodList");
  return { useAppConfig, PaymentMethodList };
}

type ListProps = React.ComponentProps<typeof import("./PaymentMethodList").PaymentMethodList>;
type ListMethod = ListProps["value"];

let root: Root | null = null;

async function mountList(
  Component: React.ComponentType<ListProps>,
  options: {
    initial: ListMethod;
    cashEligibility: ListProps["cashEligibility"];
    disabled?: boolean;
  },
) {
  const changes: ListMethod[] = [];
  function Harness({ disabled }: { disabled?: boolean }) {
    const [method, setMethod] = React.useState<ListMethod>(options.initial);
    return (
      <Component
        value={method}
        onChange={(next) => {
          changes.push(next);
          setMethod(next);
        }}
        disabled={disabled}
        cashEligibility={options.cashEligibility}
      />
    );
  }
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<Harness disabled={options.disabled} />);
  });
  await act(async () => {});
  return {
    changes,
    rerenderDisabled: async (disabled: boolean) => {
      await act(async () => {
        root!.render(<Harness disabled={disabled} />);
      });
      await act(async () => {});
    },
  };
}

const onlineButton = () => document.querySelector<HTMLButtonElement>("#payment-option-online");
const healthyCash = { allowed: true, reason: null } satisfies ListProps["cashEligibility"];
const cappedCash = {
  allowed: false,
  reason:
    "Cash on delivery is available up to ₹500 for one order. Please pay online for this order.",
} satisfies ListProps["cashEligibility"];

beforeAll(async () => {
  await import("./PaymentMethodList");
  await import("@/core/state/appConfigStore");
});

beforeEach(() => {
  toastWarning.mockClear();
  toastError.mockClear();
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: (query: string) => ({
      matches: query.includes("prefers-reduced-motion"),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  });
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  document.body.innerHTML = "";
  delete (window as unknown as { Capacitor?: unknown }).Capacitor;
});

describe("disabled (busy) freezes selection effects", () => {
  it("observed-offline force-switch does not fire while disabled, applies when it lifts", async () => {
    setNative(true);
    const { useAppConfig, PaymentMethodList } = await load();
    useAppConfig.getState().setOnline(false); // observed offline, confirmed
    const { changes, rerenderDisabled } = await mountList(PaymentMethodList, {
      initial: "online",
      cashEligibility: healthyCash,
      disabled: true,
    });
    expect(changes).toEqual([]);
    expect(toastWarning).not.toHaveBeenCalled();

    await rerenderDisabled(false);
    expect(changes).toEqual(["cash"]);
    expect(toastWarning).toHaveBeenCalledTimes(1);
  });

  it("stale cash above the cap is not flipped to online while disabled", async () => {
    setNative(true);
    const { useAppConfig, PaymentMethodList } = await load();
    useAppConfig.getState().setOnline(true);
    const { changes } = await mountList(PaymentMethodList, {
      initial: "cash",
      cashEligibility: cappedCash,
      disabled: true,
    });
    expect(changes).toEqual([]);
    expect(document.querySelector("#payment-option-cash")).toBeNull();
  });
});

describe("blocked online click copy", () => {
  it("unconfirmed connectivity: refuses without claiming offline", async () => {
    setNative(true);
    const { PaymentMethodList } = await load(); // cold start: never confirmed
    const { changes } = await mountList(PaymentMethodList, {
      initial: "online",
      cashEligibility: cappedCash,
    });
    await act(async () => {
      onlineButton()!.click();
    });
    expect(changes).toEqual([]);
    expect(toastError).toHaveBeenCalledTimes(1);
    const [title, options] = toastError.mock.calls[0] as [string, { description: string }];
    expect(title).not.toBe("Offline Mode");
    expect(options.description).not.toContain("connect to the internet");
    expect(`${title} ${options.description}`).toContain("Checking connection");
  });

  it("observed offline: still refuses with the offline explanation", async () => {
    setNative(true);
    const { useAppConfig, PaymentMethodList } = await load();
    useAppConfig.getState().setOnline(false);
    const { changes } = await mountList(PaymentMethodList, {
      initial: "cash",
      cashEligibility: healthyCash,
    });
    await act(async () => {
      onlineButton()!.click();
    });
    expect(changes).toEqual([]);
    expect(toastError).toHaveBeenCalledWith(
      "Offline Mode",
      expect.objectContaining({ description: expect.stringContaining("connect to the internet") }),
    );
  });
});
