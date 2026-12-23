/**
 * Photo-evidence resolution for ticket submission.
 *
 * A failed (or partial) upload must fail typed — never silently post a
 * ticket missing the photos the user attached — unless the caller
 * explicitly confirmed submitWithoutPhotos. Tested at the extracted
 * resolveTicketPhotoUrls seam in the node environment: rendering the hook
 * under jsdom hangs the forks worker on this host because its real import
 * graph blocks there (verified: a bare import-only jsdom test times out,
 * the same import in node passes).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  uploadEvidence: vi.fn(),
  submitTicketToLiveBackend: vi.fn(),
  listTickets: vi.fn(),
}));

vi.mock("@/features/support/services/supportService", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/support/services/supportService")>();
  return {
    ...actual,
    supportService: {
      uploadEvidence: mocks.uploadEvidence,
      submitTicketToLiveBackend: mocks.submitTicketToLiveBackend,
      listTickets: mocks.listTickets,
    },
  };
});

import { resolveTicketPhotoUrls } from "./useCustomerTickets";

const photo = (name: string) => ({ name, type: "image/jpeg", size: 1 }) as unknown as File;

const uploadFailure = {
  success: false as const,
  error: { code: "EVIDENCE_UPLOAD_FAILED", message: "boom", retryable: true },
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("resolveTicketPhotoUrls", () => {
  it("keeps pre-existing remote photos and never uploads when no files are chosen", async () => {
    const res = await resolveTicketPhotoUrls({
      existingPhotos: ["https://cdn.example/old.jpg", "data:image/png;base64,xx"],
    });

    expect(res).toEqual({ ok: true, photoUrls: ["https://cdn.example/old.jpg"] });
    expect(mocks.uploadEvidence).not.toHaveBeenCalled();
  });

  it("fails typed when the upload fails, so the caller keeps its files and does not post", async () => {
    const files = [photo("a.jpg"), photo("b.jpg")];
    mocks.uploadEvidence.mockResolvedValue(uploadFailure);

    const res = await resolveTicketPhotoUrls({ photoFiles: files });

    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe("PHOTO_UPLOAD_FAILED");
    expect(mocks.uploadEvidence).toHaveBeenCalledWith(files, expect.any(String));
  });

  it("fails typed on a partial upload (fewer https URLs than files)", async () => {
    mocks.uploadEvidence.mockResolvedValue({ success: true, data: ["https://cdn.example/a.jpg"] });

    const res = await resolveTicketPhotoUrls({ photoFiles: [photo("a.jpg"), photo("b.jpg")] });

    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe("PHOTO_UPLOAD_FAILED");
  });

  it("fails typed when an uploaded URL is not https (never stored as evidence)", async () => {
    mocks.uploadEvidence.mockResolvedValue({ success: true, data: ["data:image/png;base64,xx"] });

    const res = await resolveTicketPhotoUrls({ photoFiles: [photo("a.jpg")] });

    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe("PHOTO_UPLOAD_FAILED");
  });

  it("fails typed when the upload throws instead of returning a failure", async () => {
    mocks.uploadEvidence.mockRejectedValue(new Error("network down"));

    const res = await resolveTicketPhotoUrls({ photoFiles: [photo("a.jpg")] });

    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe("PHOTO_UPLOAD_FAILED");
  });

  it("proceeds with only pre-existing photos on explicit submitWithoutPhotos", async () => {
    mocks.uploadEvidence.mockResolvedValue(uploadFailure);

    const res = await resolveTicketPhotoUrls({
      existingPhotos: ["https://cdn.example/old.jpg"],
      photoFiles: [photo("a.jpg")],
      submitWithoutPhotos: true,
    });

    expect(res).toEqual({ ok: true, photoUrls: ["https://cdn.example/old.jpg"] });
  });

  it("returns existing plus uploaded URLs when every photo uploads", async () => {
    mocks.uploadEvidence.mockResolvedValue({
      success: true,
      data: ["https://cdn.example/a.jpg", "https://cdn.example/b.jpg"],
    });

    const res = await resolveTicketPhotoUrls({
      existingPhotos: ["https://cdn.example/old.jpg"],
      photoFiles: [photo("a.jpg"), photo("b.jpg")],
    });

    expect(res).toEqual({
      ok: true,
      photoUrls: [
        "https://cdn.example/old.jpg",
        "https://cdn.example/a.jpg",
        "https://cdn.example/b.jpg",
      ],
    });
  });

  it("allows retry with the same files after a failure", async () => {
    const files = [photo("a.jpg")];
    mocks.uploadEvidence
      .mockResolvedValueOnce(uploadFailure)
      .mockResolvedValueOnce({ success: true, data: ["https://cdn.example/a.jpg"] });

    const first = await resolveTicketPhotoUrls({ photoFiles: files });
    const second = await resolveTicketPhotoUrls({ photoFiles: files });

    expect(first.ok).toBe(false);
    expect(second).toEqual({ ok: true, photoUrls: ["https://cdn.example/a.jpg"] });
  });
});

it("uploads a file once and reuses its URL on a retry (no orphaned evidence per attempt)", async () => {
  const files = [photo("a.jpg")];
  mocks.uploadEvidence.mockResolvedValue({
    success: true,
    data: ["https://cdn.example/a.jpg"],
  });

  const first = await resolveTicketPhotoUrls({ photoFiles: files });
  const retry = await resolveTicketPhotoUrls({ photoFiles: files });

  expect(first).toEqual({ ok: true, photoUrls: ["https://cdn.example/a.jpg"] });
  expect(retry).toEqual({ ok: true, photoUrls: ["https://cdn.example/a.jpg"] });
  // One upload for one draft: the old path re-uploaded under a new
  // `new_<timestamp>` prefix on every attempt, orphaning the earlier object.
  expect(mocks.uploadEvidence).toHaveBeenCalledTimes(1);
});
