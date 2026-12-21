/**
 * @vitest-environment jsdom
 *
 * Over-limit file picks must reset the input (so the same files can be
 * re-picked), and a PHOTO_UPLOAD_FAILED result must keep the form + files
 * while offering an explicit submit-without-photos path.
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

/** Dispatch a file pick and return a probe for the input's (reset) value. */
async function pickFiles(input: HTMLInputElement, files: File[]) {
  let currentValue = "C:\\fakepath\\picked.jpg";
  Object.defineProperty(input, "value", {
    configurable: true,
    get: () => currentValue,
    set: (v: string) => {
      currentValue = v;
    },
  });
  const fileList = Object.assign(files, {
    item: (i: number) => files[i] ?? null,
  }) as unknown as FileList;
  Object.defineProperty(input, "files", { configurable: true, value: fileList });
  await act(async () => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  return () => currentValue;
}

function fileInput() {
  const input = container.querySelector<HTMLInputElement>('input[type="file"]');
  expect(input, "file input missing").not.toBeNull();
  return input!;
}

async function renderForm(onSubmit: (data: unknown) => Promise<unknown>) {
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
  return description!;
}

describe("CreateTicketForm photo handling", () => {
  it("resets the file input after an over-limit rejection so files can be re-picked", async () => {
    await renderForm(vi.fn(async () => ({ success: true })));

    const getValue = await pickFiles(fileInput(), [
      photo("a.jpg"),
      photo("b.jpg"),
      photo("c.jpg"),
      photo("d.jpg"),
    ]);

    expect(mocks.toastError).toHaveBeenCalledWith("You can upload a maximum of 3 photos");
    expect(getValue()).toBe("");
    expect(container.querySelectorAll("img")).toHaveLength(0);

    // Re-picking after the rejection works (the reset is what makes this possible).
    await pickFiles(fileInput(), [photo("a.jpg")]);
    expect(container.querySelectorAll("img")).toHaveLength(1);
  });

  it("rejects SVG files even when declared as a raster image", async () => {
    await renderForm(vi.fn(async () => ({ success: true })));
    await pickFiles(fileInput(), [
      new File(["<svg onload=alert(1)>"], "evil.svg", { type: "image/jpeg" }),
    ]);
    expect(mocks.toastError).toHaveBeenCalledWith("File evil.svg is not a supported image");
    expect(container.querySelectorAll("img")).toHaveLength(0);
  });

  it("keeps description and photos on PHOTO_UPLOAD_FAILED, then submits without photos on explicit confirmation", async () => {
    const onSubmit = vi
      .fn()
      .mockResolvedValueOnce({
        success: false,
        error: { code: "PHOTO_UPLOAD_FAILED", message: "upload failed" },
      })
      .mockResolvedValueOnce({ success: true });
    const description = await renderForm(onSubmit);
    await pickFiles(fileInput(), [photo("a.jpg")]);
    expect(container.querySelectorAll("img")).toHaveLength(1);

    const form = container.querySelector("form")!;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    // Alert offers the choice; nothing was discarded.
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("wasn't submitted");
    expect(container.querySelectorAll("img")).toHaveLength(1);
    expect(description.value).toBe("The burger arrived cold and soggy today.");
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ submitWithoutPhotos: false });
    expect(onSubmit.mock.calls[0][0].photoFiles).toHaveLength(1);

    const confirm = Array.from(container.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").includes("Submit without photos"),
    );
    expect(confirm, "submit-without-photos button missing").toBeDefined();
    await act(async () => confirm!.click());

    expect(onSubmit).toHaveBeenCalledTimes(2);
    expect(onSubmit.mock.calls[1][0]).toMatchObject({ submitWithoutPhotos: true });
    expect(onSubmit.mock.calls[1][0].photoFiles).toEqual([]);
  });
});
