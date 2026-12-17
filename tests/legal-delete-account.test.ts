import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const read = (rel: string) => readFileSync(resolve(__dirname, "..", rel), "utf8");

describe("public account-deletion web page (Google Play requirement)", () => {
  const html = read("public/legal/delete-account/index.html");

  it("is published as a standalone static page and linked from the legal index", () => {
    expect(html).toContain("<!doctype html>");
    expect(html).toContain("<title>Delete your account — Burgonomics</title>");
    expect(read("public/legal/index.html")).toContain('href="/legal/delete-account"');
  });

  it("documents both in-app deletion and the email request channel", () => {
    expect(html).toContain("Profile → Settings → Delete Account");
    expect(html).toContain("Account Deletion Request");
    expect(html).toContain("support@burgonomics.com");
    // Owner decision 2026-12-16: support@ is the temporary legal contact; the
    // dedicated privacy mailbox does not exist and must not be printed.
    expect(html).not.toContain("privacy@burgonomics.com");
    expect(html).not.toContain("nodal@burgonomics.com");
    expect(html).toContain("verify ownership");
  });

  it("covers Burgonomics Partner staff accounts as well as customers", () => {
    expect(html).toContain("Burgonomics Partner staff accounts");
    expect(html).toContain("Settings → Delete my account");
  });

  it("states what is deleted and the retention exception honestly", () => {
    expect(html).toContain("What is deleted");
    expect(html).toContain("What is kept, and why");
    expect(html).toContain("8 years");
    expect(html).toContain("our retention policy");
    // CGST Act s.36 is 72 months / 6 years from the annual-return due date;
    // 8 years is the app's own policy and must never be attributed to GST law.
    expect(html).toContain("at least 6 years");
    expect(html).not.toMatch(/GST invoices for 8 years/i);
    expect(html).not.toMatch(/GST\/accounting law are kept for 8 years/i);
    expect(html).toContain("anonymised");
    expect(html).toContain("/legal/privacy");
  });

  it("carries no unresolved template placeholders", () => {
    expect(html).not.toContain("[TO BE SUPPLIED");
    expect(html).not.toContain("{{");
  });
});
