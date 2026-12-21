/**
 * @vitest-environment jsdom
 *
 * Edge cases: invalid files must not count toward the 3-photo limit
 * (valid photos in a mixed batch survive), and the file input must stay
 * keyboard-focusable (`sr-only`, not `display:none`) with a label link.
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
let objectUrlCount = 0;

const photo = (name: string) => new File([name], name, { type: "image/jpeg" });

beforeEach(() => {
  mocks.toastError.mockClear();
  objectUrlCount = 0;
  const urlTarget = URL as unknown as Record<string, unknown>;
  urlTarget.createObjectURL = vi.fn(() => `blob:mock-${++objectUrlCount}`);
  urlTarget.revokeObjectURL = vi.fn();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

async function pickFiles(input: HTMLInputElement, files: File[]) {
  Object.defineProperty(input, "files", {
    configurable: true,
    value: Object.assign(files, { item: (i: number) => files[i] ?? null }) as unknown as FileList,
  });
  await act(async () => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function fileInput() {
  const input = container.querySelector<HTMLInputElement>('input[type="file"]');
  expect(input, "file input missing").not.toBeNull();
  return input!;
}

async function renderForm() {
  await act(async () => {
    root.render(<CreateTicketForm onSubmit={vi.fn(async () => ({ success: true })) as never} />);
  });
}

describe("CreateTicketForm edge cases", () => {
  it("does not count invalid files toward the 3-photo limit", async () => {
    await renderForm();
    await pickFiles(fileInput(), [photo("a.jpg")]);
    expect(container.querySelectorAll("img")).toHaveLength(1);
    mocks.toastError.mockClear();

    // 1 existing + 3 picked = 4 raw, but only 2 are valid images: both
    // must be accepted, with only the not-an-image toast (no max toast).
    await pickFiles(fileInput(), [
      photo("b.jpg"),
      photo("c.jpg"),
      new File(["x"], "notes.txt", { type: "text/plain" }),
    ]);

    expect(container.querySelectorAll("img")).toHaveLength(3);
    expect(mocks.toastError).toHaveBeenCalledWith("File notes.txt is not a supported image");
    expect(mocks.toastError).not.toHaveBeenCalledWith("You can upload a maximum of 3 photos");
    expect(objectUrlCount).toBe(3);
  });

  it("keeps the photo input keyboard-focusable and label-associated", async () => {
    await renderForm();
    const input = fileInput();

    expect(input.classList.contains("hidden"), "display:none input is unreachable").toBe(false);
    expect(input.classList.contains("sr-only")).toBe(true);
    expect(input.tabIndex).toBeGreaterThanOrEqual(0);
    expect(input.getAttribute("aria-label")).toBeTruthy();

    const label = Array.from(container.querySelectorAll("label")).find(
      (l) => l.htmlFor === input.id,
    );
    expect(label, "no label htmlFor pointing at the file input").toBeDefined();
    expect(label!.textContent).toContain("Add photo");
  });
});
