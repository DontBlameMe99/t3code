import { assert, describe, it } from "@effect/vitest";

import {
  bodyFromView,
  isTangledRepositoryDid,
  pullFromItem,
  pullFromView,
  pullNumber,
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
});
