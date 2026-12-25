import { describe, expect, it } from "vite-plus/test";

import { definition } from "./definition.ts";

describe("Tangled issue URLs", () => {
  it("reads handle, DID, and ticket AT URI issue links on Tangled hosts", () => {
    expect(
      definition.parseIssueUrl?.(
        new URL("https://tangled.org/Tangled.org/Core/issues/5060#comment-1"),
      ),
    ).toEqual({ host: "tangled.org", scope: "tangled.org/core", key: "5060" });
    expect(
      definition.parseIssueUrl?.(
        new URL("https://tangled.org/did:plc:j5hmlfdrwkvtxm7cjmu7j2is/issues/5060"),
      ),
    ).toEqual({
      host: "tangled.org",
      scope: "did:plc:j5hmlfdrwkvtxm7cjmu7j2is",
      key: "5060",
    });
    expect(
      definition.parseIssueUrl?.(
        new URL(
          "https://tangled.org/at://did:plc:j5hmlfdrwkvtxm7cjmu7j2is/org.tangled.track.ticket/5060",
        ),
      ),
    ).toEqual({
      host: "tangled.org",
      scope: "did:plc:j5hmlfdrwkvtxm7cjmu7j2is",
      key: "5060",
    });
  });

  it("leaves other URLs and pull requests unrecognized", () => {
    for (const url of [
      "https://github.com/acme/web/issues/42",
      "https://tangled.org/acme/web/pulls/42",
      "https://tangled.org/acme/web/issues/0",
      "https://tangled.org/acme/web/issues/42suffix",
      "https://tangled.org/at://did:plc:abc/org.tangled.pull.ticket/42",
      "https://tangled.org.evil.test/acme/web/issues/42",
      "ftp://tangled.org/acme/web/issues/42",
    ]) {
      expect(definition.parseIssueUrl?.(new URL(url)), url).toBeNull();
    }
  });
});

describe("Tangled pull request URLs", () => {
  it("reads pull request paths and legacy ticket AT URIs", () => {
    expect(
      definition.parseChangeRequestUrl(
        new URL("https://tangled.org/alice.example/repo/pulls/42/latest"),
      ),
    ).toMatchObject({ host: "tangled.org", repository: "alice.example/repo", number: 42 });
    expect(
      definition.parseChangeRequestUrl(
        new URL("https://tangled.org/at://did:plc:abc123/org.tangled.pull.ticket/42"),
      ),
    ).toMatchObject({ host: "tangled.org", repository: "did:plc:abc123", number: 42 });
    expect(
      definition.parseChangeRequestUrl(new URL("https://tangled.org/did:plc:abc123/pulls/42")),
    ).toMatchObject({ host: "tangled.org", repository: "did:plc:abc123", number: 42 });
    expect(
      definition.isChangeRequestReference(
        "https://tangled.org/at://did:plc:abc123/org.tangled.pull.ticket/42",
      ),
    ).toBe(true);
  });
});
