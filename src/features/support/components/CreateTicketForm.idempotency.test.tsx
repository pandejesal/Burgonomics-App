/**
 * @vitest-environment jsdom
 *
 * IDEMPOTENCY — the ticket form owns one retry key per DRAFT.
 *
 * A submit whose response was lost (fetch timeout, dropped connection, app
 * backgrounded) used to look like "nothing happened", so the retry posted the
 * same draft again and the backend minted a SECOND ticket. The form now sends
 * the same `idempotencyKey` on every attempt of the draft and rotates it only
 * after the server confirms the ticket, so a retry resolves to the ticket it
 * may already have created.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({ toastError: vi.fn() }));

vi.mock("sonner", () => ({ toast: { error: mocks.toastError, success: vi.fn() } }));

import { CreateTicketForm } from "./CreateTicketForm";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  mocks.toastError.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

async function renderForm(onSubmit: (data: any) => Promise<unknown>) {
  await act(async () => {
    root.render(<CreateTicketForm onSubmit={onSubmit as never} />);
  });
  const description = container.querySelector<HTMLTextAreaElement>("#support-description");
  expect(description).not.toBeNull();
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  await act(async () => {
    setValue.call(description, "The burger arrived cold and soggy today.");
    description!.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function submit() {
  const form = container.querySelector("form")!;
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}

function payloadOf(onSubmit: any, index: number) {
  return onSubmit.mock.calls[index][0] as { idempotencyKey?: string };
}

describe("CreateTicketForm idempotency key", () => {
  it("reuses the same key across a failed submit and its retry", async () => {
    const onSubmit = vi
      .fn()
      .mockResolvedValueOnce({
        success: false,
        error: { code: "SUBMIT_FAILED", message: "offline" },
      })
      .mockResolvedValueOnce({ success: true });
    await renderForm(onSubmit);

    await submit();
    expect(onSubmit).toHaveBeenCalledTimes(1);
    const key1 = payloadOf(onSubmit, 0).idempotencyKey;
    expect(typeof key1).toBe("string");
    expect(key1!.length).toBeGreaterThanOrEqual(8);

    // Retry of the same draft: same key, so a request that actually committed
    // before the timeout returns its ticket instead of creating another.
    await submit();
    expect(onSubmit).toHaveBeenCalledTimes(2);
    expect(payloadOf(onSubmit, 1).idempotencyKey).toBe(key1);
  });

  it("rotates the key after a confirmed ticket", async () => {
    const onSubmit = vi.fn().mockResolvedValue({ success: true });
    await renderForm(onSubmit);

    await submit();
    expect(onSubmit).toHaveBeenCalledTimes(1);
    const firstKey = payloadOf(onSubmit, 0).idempotencyKey;

    await submit();
    expect(onSubmit).toHaveBeenCalledTimes(2);
    const secondKey = payloadOf(onSubmit, 1).idempotencyKey;
    expect(secondKey).not.toBe(firstKey);
    expect(typeof secondKey).toBe("string");
  });

  it("rotates the key after a 409 idempotency conflict so a deliberate resubmit is a new intent", async () => {
    const onSubmit = vi
      .fn()
      .mockResolvedValueOnce({
        success: false,
        error: {
          code: "TICKET_IDEMPOTENCY_CONFLICT",
          message: "A ticket from your earlier attempt already exists with different details.",
        },
      })
      .mockResolvedValueOnce({ success: true });
    await renderForm(onSubmit);

    await submit();
    const key1 = payloadOf(onSubmit, 0).idempotencyKey;

    // Reusing the key would repeat the 409 forever; the next explicit submit
    // must be a NEW intent (the copy already told the operator to check the
    // existing ticket first).
    await submit();
    expect(onSubmit).toHaveBeenCalledTimes(2);
    expect(payloadOf(onSubmit, 1).idempotencyKey).not.toBe(key1);
  });

  it("keeps the key when the submit failed on photos and offers the same draft again", async () => {
    const onSubmit = vi
      .fn()
      .mockResolvedValueOnce({
        success: false,
        error: { code: "PHOTO_UPLOAD_FAILED", message: "upload failed" },
      })
      .mockResolvedValueOnce({ success: true });
    await renderForm(onSubmit);

    await submit();
    const key1 = payloadOf(onSubmit, 0).idempotencyKey;

    const confirm = Array.from(container.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").includes("Submit without photos"),
    );
    expect(confirm, "submit-without-photos button missing").toBeDefined();
    await act(async () => confirm!.click());

    expect(onSubmit).toHaveBeenCalledTimes(2);
    expect(payloadOf(onSubmit, 1).idempotencyKey).toBe(key1);
  });
});
