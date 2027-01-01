import { assert, describe, it } from "@effect/vitest";

import {
  bodyFromView,
  isTangledRepositoryDid,
  pullFromItem,
  pullFromView,
  pullNumber,
  stripBinaryPatches,
} from "./tangledPulls.ts";
describe("Tangled pull requests", () => {
  it("normalizes a tg list item into a pull request", () => {
    const pull = pullFromItem({
      rkey: "11",
      uri: "at://did:plc:repo/org.tangled.track.ticket/11",
      title: "Same title",
      state: "open",
      author: { did: "did:plc:alice", handle: "alice.example" },
      createdAt: "2026-10-13T12:00:00Z",
      updatedAt: "2026-10-13T12:05:00Z",
      commentCount: 2,
      sourceBranch: "feature/one",
      targetBranch: "main",
      head: "abc123",
      roundCount: 1,
      labels: [{ name: "bugfix", color: "#EF4444" }],
      assignees: [{ did: "did:plc:bob", handle: null }],
    });
    assert.deepStrictEqual(pull, {
      rkey: "11",
      uri: "at://did:plc:repo/org.tangled.track.ticket/11",
      title: "Same title",
      state: "open",
      author: { did: "did:plc:alice", handle: "alice.example" },
      createdAt: "2026-10-13T12:00:00Z",
      updatedAt: "2026-10-13T12:05:00Z",
      commentCount: 2,
      sourceBranch: "feature/one",
      targetBranch: "main",
      head: "abc123",
      roundCount: 1,
      labels: [{ name: "bugfix", color: "#EF4444" }],
      assignees: [{ did: "did:plc:bob", handle: null }],
    });
  });

  it("normalizes a merged view and reads its body", () => {
    const pull = pullFromView({
      rkey: "12",
      title: "Forked PR",
      state: "completed",
      body: "Details",
      author: { did: "did:plc:alice", handle: "alice.example" },
      createdAt: "2026-10-14T12:00:00Z",
      sourceBranch: "feature/fork",
      targetBranch: "main",
    });
    assert.strictEqual(pull.state, "merged");

    assert.strictEqual(bodyFromView({ body: null }), "");
  });

  it("only numbers numeric record keys and recognizes repository DIDs", () => {
    assert.strictEqual(pullNumber("11"), 11);
    assert.strictEqual(pullNumber("3mm4efxfkov22"), null);
    assert.strictEqual(pullNumber("0"), null);
    assert.strictEqual(isTangledRepositoryDid("did:plc:abc123"), true);
    assert.strictEqual(isTangledRepositoryDid("alice.example/repo"), false);
  });

  it("replaces binary patch payloads with Git's notice", () => {
    const patch = [
      "diff --git a/logo.png b/logo.png",
      "index 1111111..2222222 100644",
      "GIT binary patch",
      "literal 4",
      "Acme",
      "",
      "diff --git a/old name.bin b/new name.bin",
      "similarity index 80%",
      "rename from old name.bin",
      "rename to new name.bin",
      "GIT binary patch",
      "literal 4",
      "Acme",
      "",
      "diff --git a/gone.bin b/gone.bin",
      "deleted file mode 100644",
      "GIT binary patch",
      "literal 4",
      "Acme",
      "",
    ].join("\n");
    const stripped = stripBinaryPatches(patch);
    assert.include(stripped, "Binary files a/logo.png and b/logo.png differ");
    assert.include(stripped, "Binary files a/old name.bin and b/new name.bin differ");
    assert.include(stripped, "Binary files a/gone.bin and /dev/null differ");
    assert.notInclude(stripped, "GIT binary patch");
    assert.notInclude(stripped, "Acme");
  });

  it("keeps later commit metadata after a trailing binary section", () => {
    const patch = [
      "From aaa Mon Sep 17 00:00:00 2001",
      "Subject: [PATCH 1/2] first",
      "diff --git a/logo.png b/logo.png",
      "GIT binary patch",
      "literal 4",
      "Acme",
      "",
      "-- ",
      "2.45.0",
      "",
      "From bbb Mon Sep 17 00:00:00 2001",
      "Subject: [PATCH 2/2] second",
      "diff --git a/a.txt b/a.txt",
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -1 +1 @@",
      "-old",
      "+new",
      "-- ",
      "2.45.0",
    ].join("\n");
    const stripped = stripBinaryPatches(patch);
    assert.include(stripped, "Subject: [PATCH 2/2] second");
    assert.include(stripped, "diff --git a/a.txt b/a.txt");
    assert.notInclude(stripped, "Acme");
  });
});
