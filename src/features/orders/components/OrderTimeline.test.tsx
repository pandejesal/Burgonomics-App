/** @vitest-environment jsdom */
/**
 * W25-R1 F01: an unparsable step timestamp used to render the literal
 * "Invalid Date" (an invalid Date does not throw on toLocaleTimeString, so
 * the old try/catch was dead protection). Garbage is omitted; a valid ISO
 * timestamp keeps its previous time format.
 */
import { describe, it, expect } from "vitest";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { OrderTimeline } from "./OrderTimeline";
import type { OrderTimelineStep } from "../models";

function steps(timestamp: string): OrderTimelineStep[] {
  return [
    { code: "PLACED", title: "Order confirmed", timestamp, state: "current" },
    { code: "PREPARING", title: "Preparing", state: "future" },
  ];
}

describe("OrderTimeline step timestamps are safe", () => {
  it("omits an unparsable timestamp instead of rendering Invalid Date", () => {
    const html = renderToStaticMarkup(<OrderTimeline steps={steps("not-a-date")} />);
    expect(html).not.toContain("Invalid Date");
    expect(html).not.toContain("not-a-date");
  });

  it("keeps the formatted time for a valid ISO timestamp", () => {
    const timestamp = "2026-12-01T10:30:00.000Z";
    const html = renderToStaticMarkup(<OrderTimeline steps={steps(timestamp)} />);
    const expected = new Date(timestamp).toLocaleTimeString([], {
      hour: "numeric",
      minute: "2-digit",
    });
    expect(expected).not.toBe("");
    expect(html).toContain(expected);
  });
});
