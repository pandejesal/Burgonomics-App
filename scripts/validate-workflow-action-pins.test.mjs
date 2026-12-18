/**
 * Static contract guard for every `.github/workflows/*.yml` action reference.
 *
 * Run (discovered by the CI glob `node --test "scripts/*.test.mjs"`):
 *   node --test scripts/validate-workflow-action-pins.test.mjs
 *
 * Two rules, deliberately separate:
 *   1. Cross-repo rule: EVERY `uses:` in EVERY workflow is a full 40-hex commit
 *      SHA followed by a `# vN` comment, and no mutable `@vN` tag remains.
 *   2. Verified-pin rule: EVERY workflow (including the iOS lanes) must use
 *      exactly the SHAs verified against the live tags, with their matching
 *      version comments. The iOS workflows used to carry their own v7/v8 SHAs
 *      that existed nowhere else in the repository; one verified pin per action
 *      is now enforced across the whole workflow directory.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORKFLOW_DIR = path.join(ROOT, ".github", "workflows");

const REQUIRED_WORKFLOWS = [
  "android-build.yml",
  "ci.yml",
  "customer-emulator-lane.yml",
  "ios-build.yml",
  "ios-distribution.yml",
  "ios-unsigned-ipa.yml",
];

/** gh-verified SHAs and the major each tag resolves to. */
const VERIFIED_PINS = Object.freeze({
  "actions/checkout": ["11d5960a326750d5838078e36cf38b85af677262", "v4"],
  "actions/setup-node": ["49933ea5288caeca8642d1e84afbd3f7d6820020", "v4"],
  "actions/setup-java": ["cf277c60eb25467037889841efdb72551f06f6c3", "v4"],
  "actions/upload-artifact": ["ea165f8d65b6e75b540449e92b4886f43607fa02", "v4"],
  "actions/download-artifact": ["d3f86a106a0bac45b974a628896c90dbdf5c8093", "v4"],
  // v2.3.9. The earlier pin (dcedce43…) is unreachable upstream (API 422) and
  // only resolved from a warm action cache; this one answers 200 from a cold
  // runner.
  "gitleaks/gitleaks-action": ["ff98106e4c7b2bc287b24eaf42907196329070c7", "v2"],
  "gradle/actions/setup-gradle": ["6cfc8b8e8bb586cc164bef1c478c1eea3a4d6a19", "v3"],
});

const VERIFIED_PIN_WORKFLOWS = new Set(workflowFiles());
const SHA_REF = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+@[0-9a-f]{40}$/;
const VERSION_COMMENT = /^v\d+$/;
const MUTABLE_TAG_REF = /@v\d+(?:\.\d+)*$/;

function workflowFiles() {
  return readdirSync(WORKFLOW_DIR)
    .filter((name) => name.endsWith(".yml"))
    .sort();
}

/** Returns { lineNumber, action, ref, comment } for every uses: line. */
function usesReferences(source) {
  const references = [];
  source.split(/\r?\n/).forEach((line, index) => {
    if (line.trimStart().startsWith("#")) return;
    const body = line.match(/^\s*(?:-\s*)?uses:\s*(.+?)\s*$/);
    if (!body) return;
    const parts = body[1].split(/\s+#\s*/);
    const ref = parts[0].trim();
    const at = ref.lastIndexOf("@");
    references.push({
      lineNumber: index + 1,
      action: at > 0 ? ref.slice(0, at) : ref,
      ref,
      comment: parts.length > 1 ? parts.slice(1).join(" # ").trim() : null,
    });
  });
  return references;
}

test("all six workflows are present and the scan is non-vacuous", () => {
  const files = workflowFiles();
  for (const name of REQUIRED_WORKFLOWS) {
    assert.ok(files.includes(name), `workflow ${name} is missing from the pin scan`);
  }
  const total = files.reduce(
    (count, name) =>
      count + usesReferences(readFileSync(path.join(WORKFLOW_DIR, name), "utf8")).length,
    0,
  );
  assert.ok(total >= 30, `only ${total} uses: lines found — the pin scan is vacuous`);
});

test("every uses: is a 40-hex SHA with a # vN comment; no mutable @vN tag", () => {
  for (const name of workflowFiles()) {
    const source = readFileSync(path.join(WORKFLOW_DIR, name), "utf8");
    assert.doesNotMatch(source, /uses:\s*\S+@v\d+/g, `${name} still uses a mutable action tag`);
    for (const { lineNumber, action, ref, comment } of usesReferences(source)) {
      const where = `${name}:${lineNumber} (${action})`;
      assert.doesNotMatch(ref, MUTABLE_TAG_REF, `${where} uses a mutable tag: ${ref}`);
      assert.match(ref, SHA_REF, `${where} must pin a 40-hex commit SHA, got: ${ref}`);
      assert.match(comment ?? "", VERSION_COMMENT, `${where} must end with a "# vN" comment`);
    }
  }
});

test("every workflow uses exactly the gh-verified pin for each action", () => {
  for (const name of VERIFIED_PIN_WORKFLOWS) {
    const source = readFileSync(path.join(WORKFLOW_DIR, name), "utf8");
    for (const { lineNumber, action, ref, comment } of usesReferences(source)) {
      const verified = VERIFIED_PINS[action];
      assert.ok(verified, `${name}:${lineNumber} uses an unverified action: ${action}`);
      const [sha, version] = verified;
      assert.equal(ref, `${action}@${sha}`, `${name}:${lineNumber} ${action} pin mismatch`);
      assert.equal(comment, version, `${name}:${lineNumber} ${action} version comment mismatch`);
    }
  }
});

/**
 * Root-level `permissions:` block lines, or null when the workflow declares no
 * top-level block (a job-level override does not scope the other jobs). Column
 * zero is what makes it root level in a GitHub workflow document.
 */
function rootPermissionsBlock(source) {
  const lines = source.split(/\r?\n/);
  const start = lines.findIndex((line) => /^permissions:\s*$/.test(line));
  if (start === -1) return null;
  const block = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim() === "") continue;
    if (!/^\s/.test(line)) break;
    block.push(line);
  }
  return block;
}

// W6-R2-F7: `ci.yml` and `android-build.yml` inherited the repository default
// token scope, which on older repository settings is read-write, while the
// other four lanes already declared `contents: read`. Every workflow in this
// directory reads the checkout and uploads artifacts; none writes to the repo,
// so read-only contents is the whole permission set any of them may ask for.
test("every workflow declares root-level permissions with contents: read", () => {
  const offenders = [];
  for (const name of workflowFiles()) {
    const block = rootPermissionsBlock(readFileSync(path.join(WORKFLOW_DIR, name), "utf8"));
    if (block === null || block.length === 0) {
      offenders.push(`${name}: no root-level permissions: block`);
      continue;
    }
    if (!block.some((line) => /^\s+contents:\s*read\s*$/.test(line))) {
      offenders.push(`${name}: root permissions do not declare \`contents: read\``);
    }
    for (const line of block) {
      if (/:\s*write\s*$/.test(line)) {
        offenders.push(`${name}: grants write access (${line.trim()}) — these lanes only read`);
      }
    }
  }
  assert.deepStrictEqual(offenders, [], offenders.join("\n"));
  assert.ok(workflowFiles().length >= 6, "the permissions scan must cover every lane");
});

/**
 * W8-R2-F9 (2026-12-18): `actions/checkout` persists the workflow token into
 * `.git/config` by default, so every later step in the job (including `npm ci`
 * lifecycle scripts, if a future lane re-enabled them) can push to the
 * repository with the job's token. The iOS lanes already passed
 * `persist-credentials: false`; the six Linux checkouts did not.
 *
 * `unpersistedCheckoutLines` returns the 1-based line numbers of checkout steps
 * whose `with:` block does not disable credential persistence. It works on the
 * raw lines so a fixture can prove the detector is not vacuous.
 */
function unpersistedCheckoutLines(lines) {
  const offenders = [];
  lines.forEach((line, index) => {
    const uses = /^(\s*)(?:-\s*)?uses:\s*actions\/checkout@\S+(?:\s+#.*)?\s*$/.exec(line);
    if (!uses) return;
    const usesIndent = line.length - line.trimStart().length;
    // The step's dash column: the uses line may be `- uses:` itself, or a
    // sibling `uses:` under a `- name:` line already emitted.
    let dashIndent = usesIndent;
    if (!/^\s*-\s/.test(line)) {
      for (let back = index - 1; back >= 0; back -= 1) {
        const candidate = lines[back];
        if (!candidate.trim()) continue;
        const dash = /^(\s*)-\s/.exec(candidate);
        if (dash && dash[1].length < usesIndent) {
          dashIndent = dash[1].length;
          break;
        }
        if (!/^\s/.test(candidate)) break;
      }
    }
    const block = [];
    for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
      const next = lines[cursor];
      if (!next.trim()) continue;
      if (next.length - next.trimStart().length <= dashIndent) break;
      block.push(next);
    }
    if (!block.some((entry) => /^\s*persist-credentials:\s*false\s*$/.test(entry))) {
      offenders.push(index + 1);
    }
  });
  return offenders;
}

test("every actions/checkout disables credential persistence", () => {
  let checkouts = 0;
  const offenders = [];
  for (const name of workflowFiles()) {
    const lines = readFileSync(path.join(WORKFLOW_DIR, name), "utf8").split(/\r?\n/);
    const bad = unpersistedCheckoutLines(lines);
    checkouts += lines.filter((line) =>
      /^\s*(?:-\s*)?uses:\s*actions\/checkout@/.test(line),
    ).length;
    for (const line of bad) offenders.push(`${name}:${line}`);
  }
  assert.ok(checkouts >= 9, `only ${checkouts} checkouts found — the scan is vacuous`);
  assert.deepStrictEqual(
    offenders,
    [],
    "checkout must pass `with: persist-credentials: false` so the job token never lands in .git/config:\n" +
      offenders.join("\n"),
  );

  // Non-vacuity fixtures: a bare checkout and an explicit `true` must be
  // reported, and the correctly configured step must not be.
  const bare = [
    "    steps:",
    "      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4",
    "      - run: npm ci",
  ];
  assert.deepStrictEqual(unpersistedCheckoutLines(bare), [2], "a bare checkout must be flagged");
  const explicitTrue = [
    "    steps:",
    "      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4",
    "        with:",
    "          persist-credentials: true",
  ];
  assert.deepStrictEqual(
    unpersistedCheckoutLines(explicitTrue),
    [2],
    "the flag must be false, not merely present",
  );
  const correctlyConfigured = [
    "    steps:",
    "      - name: Checkout",
    "        uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4",
    "        with:",
    "          fetch-depth: 0",
    "          persist-credentials: false",
    "      - run: npm ci",
  ];
  assert.deepStrictEqual(
    unpersistedCheckoutLines(correctlyConfigured),
    [],
    "the compliant shape must pass",
  );
});
