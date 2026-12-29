/**
 * P-65 evidence WebP conversion tests for supportService.uploadEvidence.
 *
 * Runs in Vitest's node environment, so canvas/Image/createImageBitmap are
 * explicit deterministic stubs rather than real browser decoders.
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

import { supportService } from "./supportService";

interface FakeCanvasHandle {
  canvas: {
    width: number;
    height: number;
    getContext: ReturnType<typeof vi.fn>;
    toBlob: ReturnType<typeof vi.fn>;
  };
  drawImage: ReturnType<typeof vi.fn>;
}

function installCanvas(toBlobImpl?: (cb: (blob: Blob | null) => void) => void): FakeCanvasHandle {
  const drawImage = vi.fn();
  const handle: FakeCanvasHandle = {
    drawImage,
    canvas: {
      width: 0,
      height: 0,
      getContext: vi.fn(() => ({ drawImage })),
      toBlob: vi.fn((cb: (blob: Blob | null) => void) => {
        if (toBlobImpl) toBlobImpl(cb);
        else cb(new Blob(["converted-webp"], { type: "image/webp" }));
      }),
    },
  };
  vi.stubGlobal("document", {
    createElement: vi.fn((tag: string) => {
      if (tag !== "canvas") throw new Error(`unexpected element ${tag}`);
      return handle.canvas;
    }),
  });
  return handle;
}

function installCreateImageBitmap(width = 1200, height = 900) {
  const close = vi.fn();
  const fn = vi.fn(async () => ({ width, height, close }));
  vi.stubGlobal("createImageBitmap", fn);
  return { fn, close };
}

const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;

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
  URL.createObjectURL = originalCreateObjectURL;
  URL.revokeObjectURL = originalRevokeObjectURL;
  vi.restoreAllMocks();
});

describe("uploadEvidence WebP conversion (P-65)", () => {
  it("converts JPEG evidence to a .webp object with image/webp metadata and EXIF orientation", async () => {
    const canvasHandle = installCanvas();
    const { fn: bitmapFn, close } = installCreateImageBitmap(1200, 900);
    const file = new File(["jpeg-bytes"], "burger photo.jpeg", { type: "image/jpeg" });

    const res = await supportService.uploadEvidence([file], "tkt 42!");

    expect(res).toEqual({
      success: true,
      data: ["https://firebasestorage.googleapis.com/v0/b/x/o/a.webp"],
    });
    expect(bitmapFn).toHaveBeenCalledWith(file, { imageOrientation: "from-image" });
    expect(canvasHandle.canvas.width).toBe(1200);
    expect(canvasHandle.canvas.height).toBe(900);
    expect(canvasHandle.drawImage).toHaveBeenCalledWith(expect.anything(), 0, 0);
    expect(close).toHaveBeenCalledTimes(1);

    const [toBlobCb, mime, quality] = canvasHandle.canvas.toBlob.mock.calls[0] as [
      unknown,
      string,
      number,
    ];
    expect(typeof toBlobCb).toBe("function");
    expect(mime).toBe("image/webp");
    expect(quality).toBe(0.82);

    expect(mocks.uploadBytes).toHaveBeenCalledTimes(1);
    const [storageRef, body, metadata] = mocks.uploadBytes.mock.calls[0] as [
      { path: string },
      Blob,
      { contentType: string },
    ];
    expect(storageRef.path).toMatch(/^support-evidence\/uid_123\/tkt42\/\d+_burger_photo\.webp$/);
    expect(body.type).toBe("image/webp");
    expect(metadata).toEqual({ contentType: "image/webp" });
  });

  it("falls back to HTMLImageElement + canvas when createImageBitmap is unavailable", async () => {
    vi.stubGlobal("createImageBitmap", undefined);
    const canvasHandle = installCanvas();
    URL.createObjectURL = vi.fn(() => "blob:evidence-1");
    URL.revokeObjectURL = vi.fn();

    class FakeImage {
      naturalWidth = 640;
      naturalHeight = 480;
      width = 640;
      height = 480;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_value: string) {
        queueMicrotask(() => this.onload?.());
      }
    }
    vi.stubGlobal("Image", FakeImage);

    const file = new File(["png-bytes"], "proof.png", { type: "image/png" });
    const res = await supportService.uploadEvidence([file], "tkt_img");

    expect(res.success).toBe(true);
    expect(URL.createObjectURL).toHaveBeenCalledWith(file);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:evidence-1");
    expect(canvasHandle.canvas.width).toBe(640);
    expect(canvasHandle.canvas.height).toBe(480);
    expect(canvasHandle.drawImage).toHaveBeenCalledTimes(1);
    const [, , metadata] = mocks.uploadBytes.mock.calls[0] as [
      unknown,
      unknown,
      { contentType: string },
    ];
    expect(metadata.contentType).toBe("image/webp");
    const [storageRef] = mocks.uploadBytes.mock.calls[0] as [{ path: string }];
    expect(storageRef.path.endsWith("_proof.webp")).toBe(true);
  });

  it("falls back honestly to a small (<1 MB) compliant original on encode failure, keeping real name and MIME", async () => {
    installCanvas((cb) => cb(null));
    installCreateImageBitmap();
    const file = new File(["small-png"], "receipt.png", { type: "image/png" });

    const res = await supportService.uploadEvidence([file], "tkt_small");

    expect(res.success).toBe(true);
    expect(mocks.uploadBytes).toHaveBeenCalledTimes(1);
    const [storageRef, body, metadata] = mocks.uploadBytes.mock.calls[0] as [
      { path: string },
      Blob,
      { contentType: string },
    ];
    expect(body).toBe(file);
    expect(body.type).toBe("image/png");
    expect(storageRef.path.endsWith("_receipt.png")).toBe(true);
    expect(metadata).toEqual({ contentType: "image/png" });
  });

  it("does NOT label a browser's silent PNG encoder fallback as .webp", async () => {
    installCanvas((cb) => cb(new Blob(["actually-png"], { type: "image/png" })));
    installCreateImageBitmap();
    const file = new File(["original-jpeg"], "meal.jpg", { type: "image/jpeg" });

    const res = await supportService.uploadEvidence([file], "tkt_pngfallback");

    expect(res.success).toBe(true);
    const [storageRef, body, metadata] = mocks.uploadBytes.mock.calls[0] as [
      { path: string },
      Blob,
      { contentType: string },
    ];
    expect(body).toBe(file);
    expect(storageRef.path.endsWith("_meal.jpg")).toBe(true);
    expect(metadata.contentType).toBe("image/jpeg");
  });

  it("fails closed with a retryable error and NO Storage upload when a >=1 MB image cannot convert", async () => {
    vi.stubGlobal("document", undefined);
    vi.stubGlobal("createImageBitmap", undefined);
    vi.stubGlobal("Image", undefined);
    const file = new File([new Uint8Array(1024 * 1024)], "big.jpg", { type: "image/jpeg" });

    const res = await supportService.uploadEvidence([file], "tkt_big");

    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error.code).toBe("EVIDENCE_UPLOAD_FAILED");
    expect(res.error.retryable).toBe(true);
    expect(res.error.message.length).toBeGreaterThan(0);
    expect(mocks.uploadBytes).not.toHaveBeenCalled();
  });

  it("fails closed when canvas.toBlob returns null for a >=1 MB image even if decoding succeeded", async () => {
    installCanvas((cb) => cb(null));
    installCreateImageBitmap();
    const file = new File([new Uint8Array(2 * 1024 * 1024)], "large.webp", { type: "image/webp" });

    const res = await supportService.uploadEvidence([file], "tkt_webp");

    expect(res.success).toBe(false);
    if (!res.success) expect(res.error.retryable).toBe(true);
    expect(mocks.uploadBytes).not.toHaveBeenCalled();
  });

  it("prepares all files before uploading any, so a later conversion failure never half-uploads a batch", async () => {
    installCanvas((cb) => cb(null));
    installCreateImageBitmap();
    const small = new File(["ok"], "small.jpg", { type: "image/jpeg" });
    const large = new File([new Uint8Array(2 * 1024 * 1024)], "large.jpg", { type: "image/jpeg" });

    const res = await supportService.uploadEvidence([small, large], "tkt_batch");

    expect(res.success).toBe(false);
    expect(mocks.uploadBytes).not.toHaveBeenCalled();
  });

  it("bypasses WebP conversion for GIF (non-target raster) and still rejects non-images, SVG and >5 MB files", async () => {
    const canvasHandle = installCanvas();
    const { fn: bitmapFn } = installCreateImageBitmap();
    const gif = new File(["GIF89a"], "reaction.gif", { type: "image/gif" });

    const gifRes = await supportService.uploadEvidence([gif], "tkt_gif");
    expect(gifRes.success).toBe(true);
    expect(bitmapFn).not.toHaveBeenCalled();
    expect(canvasHandle.canvas.toBlob).not.toHaveBeenCalled();
    const [gifRef, gifBody, gifMeta] = mocks.uploadBytes.mock.calls[0] as [
      { path: string },
      File,
      { contentType: string },
    ];
    expect(gifBody).toBe(gif);
    expect(gifRef.path.endsWith("_reaction.gif")).toBe(true);
    expect(gifMeta.contentType).toBe("image/gif");

    mocks.uploadBytes.mockClear();
    const invalid = [
      new File(["pdf"], "doc.pdf", { type: "application/pdf" }),
      new File(["<svg/>"], "vector.svg", { type: "image/svg+xml" }),
      new File([new Uint8Array(5 * 1024 * 1024 + 1)], "huge.png", { type: "image/png" }),
    ];
    for (const bad of invalid) {
      const res = await supportService.uploadEvidence([bad], "tkt_bad");
      expect(res.success).toBe(false);
      if (!res.success) {
        expect(res.error.code).toBe("EVIDENCE_UPLOAD_FAILED");
        expect(res.error.retryable).toBe(false);
      }
    }
    expect(mocks.uploadBytes).not.toHaveBeenCalled();
  });

  it("uploads a compliant plain-object file mock (<1 MB) without crashing in a non-DOM runtime", async () => {
    vi.stubGlobal("document", undefined);
    vi.stubGlobal("createImageBitmap", undefined);
    const mockFile = { name: "a.jpg", type: "image/jpeg", size: 10 } as unknown as File;

    const res = await supportService.uploadEvidence([mockFile], "ref1");

    expect(res.success).toBe(true);
    const [storageRef, body, metadata] = mocks.uploadBytes.mock.calls[0] as [
      { path: string },
      unknown,
      { contentType: string },
    ];
    expect(body).toBe(mockFile);
    expect(storageRef.path.endsWith("_a.jpg")).toBe(true);
    expect(metadata.contentType).toBe("image/jpeg");
  });

  it("keeps the existing retryable generic error contract when Storage uploadBytes fails", async () => {
    installCanvas();
    installCreateImageBitmap();
    mocks.uploadBytes.mockRejectedValueOnce(new Error("permission-denied path pii"));

    const file = new File(["jpeg"], "ok.jpg", { type: "image/jpeg" });
    const res = await supportService.uploadEvidence([file], "tkt_storage_err");

    expect(res).toEqual({
      success: false,
      error: {
        code: "EVIDENCE_UPLOAD_FAILED",
        message: "Photo upload failed. Please try again.",
        retryable: true,
      },
    });
  });
});
