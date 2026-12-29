/**
 * HEIC/HEIF evidence rejection tests for supportService.uploadEvidence and
 * isHeicEvidenceFile. Mirrors the storage/canvas stub pattern in
 * supportService.webp.test.ts (node environment, no real decoders).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  currentUser: { uid: "uid_123", getIdToken: async () => "tok" } as {
    uid: string;
    getIdToken: () => Promise<string>;
  } | null,
  uploadBytes: vi.fn(),
  getDownloadURL: vi.fn(),
  getStorage: vi.fn(() => ({})),
  ref: vi.fn((_storage: unknown, path: string) => ({ path })),
}));

vi.mock("@/core/config/firebase", () => ({
  auth: {
    get currentUser() {
      return mocks.currentUser;
    },
  },
  getAppCheckToken: async () => null,
}));

vi.mock("firebase/storage", () => ({
  getStorage: mocks.getStorage,
  ref: mocks.ref,
  uploadBytes: mocks.uploadBytes,
  getDownloadURL: mocks.getDownloadURL,
}));

import { HEIC_EVIDENCE_ERROR_MESSAGE, isHeicEvidenceFile, supportService } from "./supportService";

function installCanvasAndDecoder() {
  const drawImage = vi.fn();
  const toBlob = vi.fn((cb: (blob: Blob | null) => void) => {
    cb(new Blob(["converted-webp"], { type: "image/webp" }));
  });
  const canvas = {
    width: 0,
    height: 0,
    getContext: vi.fn(() => ({ drawImage })),
    toBlob,
  };
  vi.stubGlobal("document", {
    createElement: vi.fn((tag: string) => {
      if (tag !== "canvas") throw new Error(`unexpected element ${tag}`);
      return canvas;
    }),
  });
  const createImageBitmap = vi.fn(async () => ({ width: 800, height: 600, close: vi.fn() }));
  vi.stubGlobal("createImageBitmap", createImageBitmap);
  return { canvas, toBlob, drawImage, createImageBitmap };
}

beforeEach(() => {
  mocks.currentUser = { uid: "uid_123", getIdToken: async () => "tok" };
  mocks.uploadBytes.mockReset();
  mocks.uploadBytes.mockResolvedValue({ ref: {} });
  mocks.getDownloadURL.mockReset();
  mocks.getDownloadURL.mockResolvedValue("https://firebasestorage.googleapis.com/v0/b/x/o/a.webp");
  mocks.getStorage.mockClear();
  mocks.ref.mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("isHeicEvidenceFile", () => {
  it("detects HEIC/HEIF MIME types case-insensitively, including sequences", () => {
    for (const type of [
      "image/heic",
      "image/heif",
      "image/heic-sequence",
      "image/heif-sequence",
      "IMAGE/HEIC",
      "Image/Heif",
      "image/heic; charset=binary",
    ]) {
      expect(isHeicEvidenceFile({ name: "IMG_1.bin", type }), type).toBe(true);
    }
  });

  it("detects .heic/.heif extensions case-insensitively even with an empty or wrong MIME", () => {
    expect(isHeicEvidenceFile({ name: "IMG_0001.HEIC", type: "" })).toBe(true);
    expect(isHeicEvidenceFile({ name: "IMG_0002.HeIf ", type: "" })).toBe(true);
    expect(isHeicEvidenceFile({ name: "photo.heic", type: "image/jpeg" })).toBe(true);
    expect(isHeicEvidenceFile({ name: "photo.heif", type: "application/octet-stream" })).toBe(true);
  });

  it("accepts ordinary JPEG/PNG/WebP/GIF files and tolerates null/malformed inputs", () => {
    for (const file of [
      { name: "a.jpg", type: "image/jpeg" },
      { name: "b.png", type: "image/png" },
      { name: "c.webp", type: "image/webp" },
      { name: "d.gif", type: "image/gif" },
      { name: "archive.heic.zip", type: "application/zip" },
      { name: "heic", type: "" },
      {},
      null,
      undefined,
    ]) {
      expect(isHeicEvidenceFile(file)).toBe(false);
    }
  });
});

describe("uploadEvidence HEIC guard", () => {
  it.each([
    ["HEIC MIME", new File(["heic-bytes"], "IMG_10.HEIC", { type: "image/heic" })],
    ["HEIF MIME", new File(["heif-bytes"], "IMG_11", { type: "image/heif" })],
    ["HEIC sequence MIME", new File(["seq"], "live.heics", { type: "image/heic-sequence" })],
    ["HEIF sequence MIME", new File(["seq"], "live2", { type: "image/heif-sequence" })],
    ["uppercase MIME", new File(["bytes"], "IMG_12", { type: "IMAGE/HEIC" })],
    [".HEIC filename with empty MIME", new File(["bytes"], "IMG_13.HEIC", { type: "" })],
    [".heif filename with empty MIME", new File(["bytes"], "IMG_14.heif", { type: "" })],
  ])(
    "rejects %s before canvas decode or Storage upload with the HEIC-specific message",
    async (_label, file) => {
      const { toBlob, createImageBitmap } = installCanvasAndDecoder();
      const fetchSpy = vi.spyOn(globalThis, "fetch");

      const res = await supportService.uploadEvidence([file], "tkt_heic");

      expect(res).toEqual({
        success: false,
        error: {
          code: "EVIDENCE_UPLOAD_FAILED",
          message: HEIC_EVIDENCE_ERROR_MESSAGE,
          retryable: false,
        },
      });
      expect(HEIC_EVIDENCE_ERROR_MESSAGE).toMatch(/HEIC/);
      expect(mocks.uploadBytes).not.toHaveBeenCalled();
      expect(mocks.getStorage).not.toHaveBeenCalled();
      expect(mocks.ref).not.toHaveBeenCalled();
      expect(createImageBitmap).not.toHaveBeenCalled();
      expect(toBlob).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    },
  );

  it("rejects a mixed batch containing one HEIC photo before uploading the valid photos", async () => {
    const { createImageBitmap } = installCanvasAndDecoder();
    const jpg = new File(["jpeg"], "ok.jpg", { type: "image/jpeg" });
    const heic = new File(["heic"], "IMG_15.HEIC", { type: "" });

    const res = await supportService.uploadEvidence([jpg, heic], "tkt_mixed");

    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.code).toBe("EVIDENCE_UPLOAD_FAILED");
    expect(res.error.message).toBe(HEIC_EVIDENCE_ERROR_MESSAGE);
    expect(res.error.retryable).toBe(false);
    expect(mocks.uploadBytes).not.toHaveBeenCalled();
    expect(createImageBitmap).not.toHaveBeenCalled();
  });

  it("still validates and converts JPEG, PNG and WebP evidence to .webp as before", async () => {
    const { toBlob } = installCanvasAndDecoder();

    for (const [name, type] of [
      ["ok.jpg", "image/jpeg"],
      ["ok.png", "image/png"],
      ["ok.webp", "image/webp"],
    ] as const) {
      const file = new File(["image-bytes"], name, { type });
      expect(isHeicEvidenceFile(file)).toBe(false);

      const res = await supportService.uploadEvidence([file], "tkt_ok");

      expect(res.success).toBe(true);
      expect(mocks.uploadBytes).toHaveBeenLastCalledWith(
        expect.objectContaining({ path: expect.stringMatching(/\.webp$/) }),
        expect.objectContaining({ type: "image/webp" }),
        { contentType: "image/webp" },
      );
    }
    expect(mocks.uploadBytes).toHaveBeenCalledTimes(3);
    expect(toBlob).toHaveBeenCalledTimes(3);
  });
});
