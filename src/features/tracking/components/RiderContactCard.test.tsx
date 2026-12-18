/** @vitest-environment jsdom */
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { RiderContactCard } from "./RiderContactCard";
import type { PorterTrackingState } from "../hooks/usePorterLiveTracking";

const tracking = (over: Partial<PorterTrackingState> = {}) =>
  ({
    riderName: "Asha Patel",
    riderPhone: "+919876543210",
    riderVehicleNumber: undefined,
    partnerName: "Borzo",
    currentStage: 3,
    isDineIn: false,
    isTakeawayOrDineIn: false,
    isDelivered: false,
    trackingUrl: undefined,
    ...over,
  }) as PorterTrackingState;

let host: HTMLDivElement | null = null;
let root: Root | null = null;

function buildRouter(card: React.ReactElement) {
  const rootRoute = createRootRoute({ component: () => <Outlet /> });
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => card,
  });
  const supportRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/support",
    component: () => <div>Support centre</div>,
  });
  return createRouter({
    routeTree: rootRoute.addChildren([indexRoute, supportRoute]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
}

async function mount(state: PorterTrackingState, onOpenSupport?: () => void) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const router = buildRouter(
    <RiderContactCard tracking={state} storePhone="+919800000000" onOpenSupport={onOpenSupport} />,
  );
  await act(async () => root!.render(<RouterProvider router={router} />));
  await act(async () => {
    await router.load();
  });
  return { host, root, router };
}

async function flush() {
  await act(async () => {
    for (let i = 0; i < 5; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  });
}

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  host?.remove();
  host = null;
  document.body.innerHTML = "";
});

const riderLink = (container: HTMLElement) =>
  container.querySelector('a[href="tel:+919876543210"]');

describe("RiderContactCard rider contact", () => {
  it("offers Call Rider while the order is on its way", async () => {
    const { host } = await mount(tracking());
    expect(riderLink(host), "rider tel link").not.toBeNull();
    expect(host.textContent).toContain("Assigned rider");
  });

  it("removes the rider's number once the order is delivered", async () => {
    // A delivered customer has no reason to keep a one-tap line to the rider's
    // personal phone. Call Store stays for anything that goes wrong afterwards.
    const { host } = await mount(tracking({ currentStage: 4, isDelivered: true }));
    expect(riderLink(host), "rider tel link").toBeNull();
    expect(host.textContent).not.toContain("Call Rider");
    expect(host.textContent).not.toContain("Contact available upon dispatch");
    expect(host.textContent).toContain("Delivered by");
    expect(host.textContent).toContain("Asha Patel");
    expect(host.querySelector('a[href="tel:+919800000000"]'), "store link").not.toBeNull();
  });
});

describe("RiderContactCard partner heading", () => {
  it("shows the label above a named courier", async () => {
    const { host } = await mount(tracking({ partnerName: "Borzo" }));
    expect(host.textContent).toContain("Delivery partner");
    expect(host.textContent).toContain("Borzo");
  });

  it("does not repeat 'Delivery partner' when the order names no courier", async () => {
    const { host } = await mount(tracking({ partnerName: "Delivery partner" }));
    const repeats = host.textContent!.match(/Delivery partner/g) ?? [];
    expect(repeats).toHaveLength(1);
  });
});

describe("RiderContactCard fulfillment copy (W11-R1-F5)", () => {
  it("renders table-service copy with the table number for dine-in", async () => {
    const { host } = await mount(
      tracking({ isDineIn: true, isTakeawayOrDineIn: true, tableNumber: "7" }),
    );

    expect(host.textContent).toContain("Table Service");
    expect(host.textContent).toContain("Table 7");
    expect(host.textContent).not.toContain("Self-Pickup Counter Order");
    expect(host.textContent).not.toContain("express takeaway counter");
  });

  it("keeps the counter-pickup copy for takeaway", async () => {
    const { host } = await mount(tracking({ isDineIn: false, isTakeawayOrDineIn: true }));

    expect(host.textContent).toContain("Self-Pickup Counter Order");
    expect(host.textContent).toContain("express takeaway counter");
    expect(host.textContent).not.toContain("Table Service");
  });
});

describe("RiderContactCard support routing (W11-R1-F9)", () => {
  it("navigates the fallback Support action through the router", async () => {
    const { host } = await mount(tracking());
    const support = [...host.querySelectorAll("a")].find((a) => a.textContent?.includes("Support"));
    expect(support, "support link").toBeTruthy();
    expect(support!.getAttribute("href")).toBe("/support");

    await act(async () => support!.click());
    await flush();

    expect(host.textContent).toContain("Support centre");
  });
});
