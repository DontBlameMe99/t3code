import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { describe, expect, it } from "vite-plus/test";

import { appSignInTargetForRemote, sourceControlClients } from "./sourceControlClients.ts";

const parse = (url: string) => {
  const parsed = sourceControlClients.parseChangeRequestUrl(url);
  if (parsed === null) return null;
  const { repositoryUrl: _repositoryUrl, ...link } = parsed.link;
  return link;
};
const kindOf = (url: string) => sourceControlClients.parseChangeRequestUrl(url)?.definition.kind;

describe("sourceControlClients.parseChangeRequestUrl", () => {
  it("reads a GitHub pull request, lower-casing the repository", () => {
    expect(parse("https://github.com/T3Tools/T3Code/pull/123")).toEqual({
      host: "github.com",
      repository: "t3tools/t3code",
      number: 123,
    });
  });

  it("reads a GitCafe pull request at its canonical /pull/ path and the older /pulls/ path", () => {
    for (const path of ["pull", "pulls"]) {
      const url = `https://git.cafe/PingDotGG/T3Code/${path}/23897`;
      expect(parse(url), path).toEqual({
        host: "git.cafe",
        repository: "pingdotgg/t3code",
        number: 23897,
      });
      expect(kindOf(url), path).toBe("gitcafe");
    }
    expect(parse("https://staging.git.cafe/team/repo/pull/7/files")).toEqual({
      host: "staging.git.cafe",
      repository: "team/repo",
      number: 7,
    });
  });

  it("reads a Cursor Origin pull request under Origin's git host, not as GitHub's /pull/", () => {
    for (const url of [
      "https://cursor.com/codebase/Acme.Team/Web-App/pull/42",
      "http://www.cursor.com/codebase/Acme.Team/Web-App/pull/42/files?w=1#diff",
    ]) {
      expect(parse(url), url).toEqual({
        host: "origin.cursor.com",
        repository: "acme.team/web-app",
        number: 42,
      });
      expect(kindOf(url), url).toBe("cursor-origin");
    }
    expect(
      sourceControlClients.parseChangeRequestUrl("https://cursor.com/codebase/acme/web/pull/42")
        ?.link.repositoryUrl,
    ).toBe("https://cursor.com/codebase/acme/web");
    expect(parse("https://cursor.com/codebase/acme/web")).toBeNull();
    expect(kindOf("https://www.cursor.com/updates/pull/42")).toBeUndefined();
    expect(kindOf("https://github.com/acme/web/pull/42")).toBe("github");
  });

  it("reads a GitHub pull request on any host, so GitHub Enterprise works on its own name", () => {
    expect(parse("https://code.github.example.com/acme/web/pull/42")).toEqual({
      host: "code.github.example.com",
      repository: "acme/web",
      number: 42,
    });
    expect(kindOf("https://scm.example.test/acme/web/pull/42")).toBe("github");
    expect(
      sourceControlClients.changeRequestUrlFromReferenceAutolink(
        "https://code.github.example.com/acme/web/issues/42",
      ),
    ).toBe("https://code.github.example.com/acme/web/pull/42");
  });

  it("reads a GitLab merge request on any host, nested groups and all", () => {
    expect(parse("https://gitlab.com/t3tools/platform/t3code/-/merge_requests/42")).toEqual({
      host: "gitlab.com",
      repository: "t3tools/platform/t3code",
      number: 42,
    });
    expect(parse("https://code.acme.test/team/project/-/merge_requests/9")).toEqual({
      host: "code.acme.test",
      repository: "team/project",
      number: 9,
    });
    const nested = "https://forge.example/acme/team/pull/123/-/merge_requests/7";
    expect(parse(nested)).toEqual({
      host: "forge.example",
      repository: "acme/team/pull/123",
      number: 7,
    });
    expect(kindOf(nested)).toBe("gitlab");
    expect(
      sourceControlClients.changeRequestUrlFromReferenceAutolink(
        "https://gitlab.com/team/apps/web/-/merge_requests/42",
      ),
    ).toBe("https://gitlab.com/team/apps/web/-/merge_requests/42");
  });

  it("reads Bitbucket and both Azure DevOps URL forms", () => {
    expect(parse("https://bitbucket.org/workspace/repo/pull-requests/5")).toEqual({
      host: "bitbucket.org",
      repository: "workspace/repo",
      number: 5,
    });
    expect(parse("https://dev.azure.com/acme/platform/_git/t3code/pullrequest/17")).toEqual({
      host: "dev.azure.com",
      repository: "acme/platform/_git/t3code",
      number: 17,
    });
    expect(parse("https://acme.visualstudio.com/platform/_git/t3code/pullrequest/17")).toEqual({
      host: "acme.visualstudio.com",
      repository: "platform/_git/t3code",
      number: 17,
    });
  });

  it("survives trailing segments, a trailing slash and a query string", () => {
    expect(parse("https://github.com/t3tools/t3code/pull/123/files?w=1")).toEqual({
      host: "github.com",
      repository: "t3tools/t3code",
      number: 123,
    });
    expect(parse("https://github.com/t3tools/t3code/pull/123/")).toEqual({
      host: "github.com",
      repository: "t3tools/t3code",
      number: 123,
    });
  });

  it("claims nothing it cannot be sure of", () => {
    for (const link of [
      "https://github.com/t3tools/t3code/issues/123",
      "https://git.cafe/pingdotgg/t3code/issues/23897",
      "https://git.cafe/pingdotgg/t3code/pull/abc",
      "https://git.cafe/pingdotgg/t3code",
      "https://github.com/t3tools/t3code/commit/0a1b2c3",
      "https://github.com/t3tools/t3code",
      "https://github.com/t3tools/t3code/pull/abc",
      "https://gitlab.com/t3tools/t3code/-/issues/12",
      "https://blog.example.test/2026/updates/archive/pull/3",
      "https://scm.example.test/tfs/Collection/Project/_git/Repo",
      "https://scm.example.test/tfs/Collection/Project/pullrequest/123",
      "https://scm.example.test/tfs/Collection/Project/_git/Repo/pullrequest/abc",
      "https://scm.example.test/tfs/Collection/Project/_git/Repo/pullrequest/0",
      "https://scm.example.test/tfs/Collection/Project/_git/Repo/pullrequest/9007199254740992",
      "ftp://scm.example.test/tfs/Collection/Project/_git/Repo/pullrequest/123",
      "javascript:alert(1)//github.com/t3tools/t3code/pull/1",
      "not a url",
    ]) {
      expect(parse(link), link).toBeNull();
    }
  });
});

describe("sourceControlClients.parseCommitUrl", () => {
  it("leaves a GitLab group page to no host, not even an any-host route", () => {
    expect(
      sourceControlClients.parseCommitUrl(
        "https://gitlab.com/groups/gitlab-org/-/commit/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      ),
    ).toBeNull();
  });
});

describe("sourceControlClients.isSameChangeRequest", () => {
  const linked = "https://github.com/pingdotgg/t3code/pull/42";

  it("matches the same pull request whatever its case or trailing path", () => {
    expect(
      sourceControlClients.isSameChangeRequest(
        linked,
        "https://github.com/PingDotGG/T3Code/pull/42/files",
      ),
    ).toBe(true);
  });
});

describe("sourceControlClients.recognizeRemote", () => {
  const kindOfRemote = (url: string) => sourceControlClients.recognizeRemote(url)?.kind ?? null;

  it("asks hosts in a fixed order when one hostname carries several hosts' labels", () => {
    expect(kindOfRemote("https://gitea.github.example/o/r")).toBe("forgejo");
    expect(kindOfRemote("https://forgejo.gitlab.example/o/r")).toBe("forgejo");
    expect(kindOfRemote("https://gitlab.github.example/o/r")).toBe("github");
    expect(kindOfRemote("https://bitbucket.gitlab.example/o/r")).toBe("gitlab");
    expect(kindOfRemote("https://bitbucket.visualstudio.com/p/_git/r")).toBe("azure-devops");
    expect(kindOfRemote("git@git.cafe:pingdotgg/t3code.git")).toBe("gitcafe");
    for (const remote of [
      "git@tangled.org:alice.example/repo",
      "https://tangled.org/alice.example/repo.git",
      "https://knot1.tangled.sh/alice.example/repo",
      "ssh://git@knot.tangled.org/alice.example/repo.git",
      "git@tangled.org:did:plc:abc123",
    ]) {
      expect(kindOfRemote(remote), remote).toBe("tangled");
    }
    expect(kindOfRemote("https://origin.cursor.com/acme/web.git")).toBe("cursor-origin");
    expect(sourceControlClients.canonicalRepositoryKey("knot1.tangled.sh/acme.example/web")).toBe(
      "tangled.org/acme.example/web",
    );
    expect(
      sourceControlClients.findByRepositoryKey("knot1.tangled.sh/acme.example/web")?.kind,
    ).toBe("tangled");
  });
  it("reads a remote no host claims as an unknown host, and a local path as no host", () => {
    expect(
      sourceControlClients.recognizeRemote("https://self-hosted.example.test:8443/group/repo.git"),
    ).toEqual({
      kind: "unknown",
      name: "self-hosted.example.test:8443",
      baseUrl: "https://self-hosted.example.test:8443",
    });
    expect(sourceControlClients.recognizeRemote("git@github-work:owner/repo.git")).toEqual({
      kind: "unknown",
      name: "github-work",
      baseUrl: "https://github-work",
    });
    for (const local of ["/srv/git/repo.git", "C:/repos/project", "file:///srv/git/repo.git", ""]) {
      expect(sourceControlClients.recognizeRemote(local), local).toBeNull();
    }
  });
});

describe("sourceControlClients repository keys", () => {
  // Persisted as `repositoryIdentity.canonicalKey` and in thread pull request keys.
  it.each([
    ["git@github.com:T3Tools/T3Code.git", "github.com/t3tools/t3code"],
    ["ssh://git@gitlab.company.com:2222/team/project.git", "gitlab.company.com/team/project"],
    [
      "git@ssh.dev.azure.com:v3/T3Tools/Platform/T3Code",
      "dev.azure.com/t3tools/platform/_git/t3code",
    ],
  ])("keys %s as %s", (remote, key) => {
    expect(sourceControlClients.repositoryKeyFromRemote(remote)).toBe(key);
  });
});

describe("sourceControlClients project hosts", () => {
  it.each([
    ["https://github.com/acme/web.git", "https://github.com/me/web.git", true],
    ["https://github.com/acme/web.git", "https://gitlab.com/me/web.git", false],
  ] as const)(
    "reads a fork's issues beside upstream %s's only when origin %s is on its server",
    (remoteUrl, originUrl, both) => {
      const identity = {
        canonicalKey: "github.com/acme/web",
        locator: { source: "git-remote" as const, remoteName: "upstream", remoteUrl },
        provider: SourceControlProviderKind.make("github"),
        displayName: "acme/web",
        origin: { canonicalKey: `${new URL(originUrl).hostname}/me/web`, remoteUrl: originUrl },
      };
      expect(sourceControlClients.issueBindings(identity).map((binding) => binding.scope)).toEqual(
        both ? ["acme/web", "me/web"] : ["acme/web"],
      );
    },
  );
});

describe("appSignInTargetForRemote", () => {
  it("names the repository a GitHub remote points at, in the remote's casing", () => {
    for (const remote of [
      "https://github.com/octocat/Hello-World.git",
      "git@github.com:octocat/Hello-World.git",
    ]) {
      expect(appSignInTargetForRemote(remote)?.input).toEqual({
        provider: "github",
        host: "github.com",
        repository: "octocat/Hello-World",
      });
    }
  });

  it("skips hosts the app is not registered on", () => {
    expect(appSignInTargetForRemote("https://ghe.acme.test/acme/web.git")).toBeNull();
    expect(appSignInTargetForRemote("https://gitlab.com/acme/web.git")).toBeNull();
  });

  it("gives Tangled its own hostnames even though Forgejo claims /pulls/ everywhere", () => {
    const kindOf = (url: string) => sourceControlClients.findByChangeRequestUrl(url)?.kind;
    expect(kindOf("https://tangled.org/acme.example/web/pulls/7")).toBe("tangled");
    expect(kindOf("https://knot1.tangled.sh/acme.example/web/pulls/7")).toBe("tangled");
    expect(
      sourceControlClients
        .get("tangled")
        .parseChangeRequestUrl(new URL("https://tangled.org/did:plc:abc123/pulls/7")),
    ).toMatchObject({ repository: "did%3aplc%3aabc123", number: 7 });
    // A knot the appview does not serve still falls through to the host that claims any domain.
    expect(kindOf("https://forge.example/acme/web/pulls/7")).toBe("forgejo");
    // A checkout from a knot still owns the appview's links to its pull requests.
    const tangled = sourceControlClients.get("tangled");
    const link = tangled.parseChangeRequestUrl(
      new URL("https://tangled.org/acme.example/web/pulls/7"),
    )!;
    const knotCheckout = {
      canonicalKey: "knot1.tangled.sh/acme.example/web",
      displayName: "acme.example/web",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://knot1.tangled.sh/acme.example/web",
      },
    };
    expect(tangled.isChangeRequestInRepository(knotCheckout, link)).toBe(true);
    expect(tangled.canReadChangeRequestOnHost(knotCheckout, link)).toBe(true);
    const customKnotCheckout = {
      canonicalKey: "knot.dontblameme.dev/acme.example/web",
      displayName: "acme.example/web",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://knot.dontblameme.dev/acme.example/web",
      },
    };
    expect(tangled.isChangeRequestInRepository(customKnotCheckout, link)).toBe(true);
    expect(tangled.canReadChangeRequestOnHost(customKnotCheckout, link)).toBe(true);
  });

  it("offers Tangled merge, close, and reopen actions, and no checkout command", () => {
    expect([...sourceControlClients.get("tangled").changeRequestActions].sort()).toEqual([
      "close",
      "merge",
      "reopen",
    ]);
    // The CLI does not offer a checkout command for a pull request number.
    expect(
      sourceControlClients.get("tangled").checkoutCommand({ number: 7, headBranch: "f" }),
    ).toBeNull();
  });
});
