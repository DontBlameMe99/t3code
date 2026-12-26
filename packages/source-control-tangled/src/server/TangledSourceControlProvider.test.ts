import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { GitCommandError } from "@t3tools/contracts/git";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { VcsProcessSpawnError } from "@t3tools/contracts/vcs";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HttpClient from "effect/http/HttpClient";
import type * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import * as TangledCli from "./TangledCli.ts";
import * as TangledIssueTracker from "./TangledIssueTracker.ts";
import * as TangledSourceControlProvider from "./TangledSourceControlProvider.ts";

const context = (remoteUrl: string) =>
  ({
    provider: { kind: TangledSourceControlProvider.KIND, name: "Tangled", baseUrl: "tangled.org" },
    remoteName: "origin",
    remoteUrl,
  }) as const;

const REMOTE = context("git@tangled.org:alice.example/repo");
const unusedHttpClient = HttpClient.make(() => Effect.die("Unexpected HTTP request"));

interface Route {
  readonly stdout: string;
  readonly stderr?: string;
  readonly exitCode?: number;
}

interface Call {
  readonly args: ReadonlyArray<string>;
  readonly env?: NodeJS.ProcessEnv | undefined;
}

/**
 * A `tg` stand-in that answers from `routes`, keyed by the subcommand and its arguments. Anything
 * unscripted dies, so an unexpected command is visible in the failure.
 */
function fakeTg(routes: Readonly<Record<string, Route>>) {
  const calls: Array<Call> = [];
  const run: SourceControlHost.SourceControlHost["Service"]["process"]["run"] = (input) => {
    const args = [...input.args];
    calls.push({ args, ...(input.env === undefined ? {} : { env: input.env }) });
    const key = args.join(" ");
    const route = routes[key];
    if (route === undefined) return Effect.die(`Unexpected tg ${key}`);
    return Effect.succeed(
      TestSourceControlHost.processOutput(route.stdout, {
        stderr: route.stderr ?? "",
        exitCode: ChildProcessSpawner.ExitCode(route.exitCode ?? 0),
      }),
    );
  };
  return { calls, layer: TestSourceControlHost.layer({ process: { run } }) };
}

const serve =
  (tg: ReturnType<typeof fakeTg>, client = unusedHttpClient) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provide(
        Layer.mergeAll(
          TangledCli.layer.pipe(Layer.provideMerge(tg.layer)),
          Layer.succeed(HttpClient.HttpClient, client),
        ),
      ),
    );

const signedIn = {
  authenticated: true,
  status: "active",
  handle: "alice.example",
  did: "did:plc:alice",
};

describe("TangledSourceControlProvider.parseAuth", () => {
  it("reads the signed-in account from tg auth status", () => {
    const result = TangledSourceControlProvider.parseAuth({
      stdout: JSON.stringify(signedIn),
      stderr: "",
      exitCode: ChildProcessSpawner.ExitCode(0),
    });
    assert.strictEqual(result.status, "authenticated");
    assert.deepStrictEqual(result.account, Option.some("alice.example"));
    assert.deepStrictEqual(result.host, Option.some("tangled.org"));
  });

  it("reads a signed-out status and an expired session as unauthenticated", () => {
    const signedOut = TangledSourceControlProvider.parseAuth({
      stdout: JSON.stringify({ authenticated: false }),
      stderr: "",
      exitCode: ChildProcessSpawner.ExitCode(0),
    });
    assert.strictEqual(signedOut.status, "unauthenticated");
    const expired = TangledSourceControlProvider.parseAuth({
      stdout: JSON.stringify({ ...signedIn, status: "expired" }),
      stderr: "",
      exitCode: ChildProcessSpawner.ExitCode(0),
    });
    assert.strictEqual(expired.status, "unauthenticated");
  });

  it("reads unreadable output as unknown and preserves the tg login hint", () => {
    const signedOut = TangledSourceControlProvider.parseAuth({
      stdout: "",
      stderr: 'Error: not logged in; run "tg auth login" first',
      exitCode: ChildProcessSpawner.ExitCode(1),
    });
    assert.strictEqual(signedOut.status, "unauthenticated");

    const unreadable = TangledSourceControlProvider.parseAuth({
      stdout: "",
      stderr: "Error: something unexpected",
      exitCode: ChildProcessSpawner.ExitCode(1),
    });
    assert.strictEqual(unreadable.status, "unknown");
    assert.deepStrictEqual(unreadable.detail, Option.some("Error: something unexpected"));
  });
});

describe("TangledSourceControlProvider.discovery", () => {
  it("probes the tg binary on PATH the way other CLI hosts do", () => {
    const { discovery } = TangledSourceControlProvider;
    assert.strictEqual(discovery.type, "cli");
    assert.strictEqual(discovery.executable, "tg");
    assert.deepStrictEqual(discovery.versionArgs, ["--version"]);
    assert.deepStrictEqual(discovery.authArgs, ["auth", "status", "--json"]);
    assert.strictEqual(discovery.label, "Tangled");
  });

  it("recognizes a custom knot remote through tg repo view", () => {
    const discovery = TangledSourceControlProvider.discovery;
    const context = {
      provider: {
        kind: SourceControlProviderKind.make("unknown"),
        name: "knot.dontblameme.dev",
        baseUrl: "https://knot.dontblameme.dev",
      },
      remoteName: "origin",
      remoteUrl: "https://knot.dontblameme.dev/dontblameme.dontblameme.dev/website",
    } as const;
    assert.deepStrictEqual(discovery.remoteRefinementArgs?.(context), [
      "repo",
      "view",
      "dontblameme.dontblameme.dev/website",
      "--json",
    ]);
    const refined = discovery.refineUnknownRemote?.({
      cwd: "/repo",
      context,
      auth: {
        stdout: JSON.stringify({ name: "website" }),
        stderr: "",
        exitCode: ChildProcessSpawner.ExitCode(0),
      },
    });
    assert.deepStrictEqual(refined, {
      kind: TangledSourceControlProvider.KIND,
      name: "Tangled",
      baseUrl: "https://tangled.org",
    });
    assert.deepStrictEqual(
      discovery.refineUnknownRemote?.({
        cwd: "/repo",
        context,
        auth: {
          stdout: "",
          stderr:
            'Error: resolve repository "at://did:plc:owner/org.tangled.repo.declaration/missing": API request failed (HTTP 404): RecordNotFound: record not found',
          exitCode: ChildProcessSpawner.ExitCode(1),
        },
      }),
      { kind: TangledSourceControlProvider.KIND, name: "Tangled", baseUrl: "https://tangled.org" },
    );
    assert.strictEqual(
      discovery.refineUnknownRemote?.({
        cwd: "/repo",
        context,
        auth: {
          stdout: "",
          stderr: 'Error: expected handle/repo or repository DID, got "nope"',
          exitCode: ChildProcessSpawner.ExitCode(1),
        },
      }),
      null,
    );
    assert.strictEqual(
      discovery.refineUnknownRemote?.({
        cwd: "/repo",
        context,
        auth: {
          stdout: "",
          stderr: "Error: network unreachable",
          exitCode: ChildProcessSpawner.ExitCode(1),
        },
      }),
      undefined,
    );
  });
});

describe("TangledSourceControlProvider.defaultBranchFromSymref", () => {
  it("reads the branch git ls-remote --symref points HEAD at", () => {
    assert.strictEqual(
      TangledSourceControlProvider.defaultBranchFromSymref(
        "ref: refs/heads/main\tHEAD\nf2460055a6527526508b0fa1bed674b917f447f7\tHEAD\n",
      ),
      "main",
    );
  });

  it("is null when the remote names no HEAD symref", () => {
    assert.strictEqual(
      TangledSourceControlProvider.defaultBranchFromSymref("f2460055\trefs/heads/main\n"),
      null,
    );
  });
});

describe("createChangeRequest", () => {
  const create = (overrides: Partial<Parameters<typeof createChangeRequestInput>[0]> = {}) =>
    Effect.gen(function* () {
      const provider = yield* TangledSourceControlProvider.make;
      return yield* provider.createChangeRequest({
        cwd: "/repo",
        context: REMOTE,
        baseRefName: "main",
        headSelector: "feature",
        title: "Add a thing",
        bodyFile: "/tmp/body.md",
        ...overrides,
      });
    });

  const createChangeRequestInput = (input: {
    readonly cwd: string;
    readonly context: typeof REMOTE;
    readonly target?: { readonly refName: string; readonly repository: string };
    readonly source?: { readonly refName: string; readonly repository: string };
    readonly baseRefName: string;
    readonly headSelector: string;
    readonly title: string;
    readonly bodyFile: string;
  }) => input;

  it.effect("creates a pull request with the body file", () => {
    const tg = fakeTg({
      "pr create --title Add a thing --body-file /tmp/body.md --head feature --base main -R alice.example/repo":
        { stdout: "" },
    });
    return create().pipe(
      Effect.map(() => {
        assert.deepStrictEqual(tg.calls[0]?.args, [
          "pr",
          "create",
          "--title",
          "Add a thing",
          "--body-file",
          "/tmp/body.md",
          "--head",
          "feature",
          "--base",
          "main",
          "-R",
          "alice.example/repo",
        ]);
      }),
      serve(tg),
    );
  });

  it.effect("creates from a DID remote without passing -R, which takes no DID", () => {
    const tg = fakeTg({
      "pr create --title Add a thing --body-file /tmp/body.md --head feature --base main": {
        stdout: "",
      },
    });
    return create({
      context: context("git@tangled.org:did:plc:4ygmvhvc6kw3w7j4fmd4eiqp"),
    }).pipe(
      Effect.map(() => {
        assert.ok(!tg.calls[0]?.args.includes("-R"));
      }),
      serve(tg),
    );
  });

  it.effect("refuses a fork source repository the CLI cannot name", () => {
    const tg = fakeTg({});
    return create({
      target: { refName: "main", repository: "alice.example/repo" },
      source: { refName: "feature", repository: "bob.example/repo" },
    }).pipe(
      Effect.flip,
      Effect.map((error) => {
        assert.match(error.detail, /cannot name a fork's source repository/u);
        assert.deepStrictEqual(tg.calls, []);
      }),
      serve(tg),
    );
  });

  it.effect("refuses an owner-qualified head selector from another account", () => {
    const tg = fakeTg({});
    return create({ headSelector: "bob.example:feature" }).pipe(
      Effect.flip,
      Effect.map((error) => {
        assert.match(error.detail, /bob\.example's fork/u);
        assert.deepStrictEqual(tg.calls, []);
      }),
      serve(tg),
    );
  });

  it.effect("reports what tg said when the pull request itself fails", () => {
    const tg = fakeTg({
      "pr create --title Add a thing --body-file /tmp/body.md --head feature --base main -R alice.example/repo":
        {
          stdout: "",
          stderr: "Error: branch feature has no commits ahead of main",
          exitCode: 1,
        },
    });
    return create().pipe(
      Effect.flip,
      Effect.map((error) => {
        assert.match(error.detail, /no commits ahead/u);
        assert.strictEqual(error.command, "tg");
      }),
      serve(tg),
    );
  });
});

describe("TangledSourceControlProvider.make", () => {
  it.effect("returns clone URLs for the repository the remote names", () => {
    const tg = fakeTg({
      "repo view alice.example/repo --json": {
        stdout: JSON.stringify({ name: "repo", author: "alice.example" }),
      },
    });
    return Effect.gen(function* () {
      const provider = yield* TangledSourceControlProvider.make;
      const urls = yield* provider.getRepositoryCloneUrls({
        cwd: "/repo",
        context: REMOTE,
        repository: "alice.example/repo",
      });
      assert.deepStrictEqual(urls, {
        nameWithOwner: "alice.example/repo",
        url: "https://tangled.org/alice.example/repo",
        sshUrl: "git@tangled.org:alice.example/repo",
      });
      assert.deepStrictEqual(
        tg.calls.map((call) => call.args),
        [["repo", "view", "alice.example/repo", "--json"]],
      );
    }).pipe(serve(tg));
  });

  it.effect("accepts a repository DID remote without asking tg to resolve it", () => {
    const tg = fakeTg({});
    return Effect.gen(function* () {
      const provider = yield* TangledSourceControlProvider.make;
      const urls = yield* provider.getRepositoryCloneUrls({
        cwd: "/repo",
        context: context("git@tangled.org:did:plc:4ygmvhvc6kw3w7j4fmd4eiqp"),
        repository: "did:plc:4ygmvhvc6kw3w7j4fmd4eiqp",
      });
      assert.deepStrictEqual(urls, {
        nameWithOwner: "did:plc:4ygmvhvc6kw3w7j4fmd4eiqp",
        url: "https://tangled.org/did:plc:4ygmvhvc6kw3w7j4fmd4eiqp",
        sshUrl: "git@tangled.org:did:plc:4ygmvhvc6kw3w7j4fmd4eiqp",
      });
      assert.deepStrictEqual(tg.calls, []);
    }).pipe(serve(tg));
  });

  it.effect("reports what tg said when the repository does not resolve", () => {
    const tg = fakeTg({
      "repo view alice.example/missing --json": {
        stdout: "",
        stderr:
          'Error: resolve repository "at://did:plc:alice/org.tangled.repo.declaration/missing": API request failed (HTTP 404): RecordNotFound: record not found',
        exitCode: 1,
      },
    });
    return Effect.gen(function* () {
      const provider = yield* TangledSourceControlProvider.make;
      const error = yield* provider
        .getRepositoryCloneUrls({
          cwd: "/repo",
          context: context("git@tangled.org:alice.example/missing"),
          repository: "alice.example/missing",
        })
        .pipe(Effect.flip);
      assert.strictEqual(error.operation, "getRepositoryCloneUrls");
      assert.strictEqual(error.command, "tg");
      assert.match(error.detail, /not found/u);
    }).pipe(serve(tg));
  });

  it.effect.each(["alice.example", "did:plc:alice"])(
    "creates a repository for the confirmed owner %s",
    (owner) => {
      const tg = fakeTg({
        "auth status --json": { stdout: JSON.stringify(signedIn) },
        "repo create repo --json": {
          stdout: JSON.stringify({ name: "repo", handle: "alice.example" }),
        },
      });
      return Effect.gen(function* () {
        const provider = yield* TangledSourceControlProvider.make;
        const urls = yield* provider.createRepository({
          cwd: "/repo",
          repository: `${owner}/repo`,
          visibility: "public",
        });
        assert.deepStrictEqual(urls, {
          nameWithOwner: `${owner}/repo`,
          url: `https://tangled.org/${owner}/repo`,
          sshUrl: `git@tangled.org:${owner}/repo`,
        });
        assert.deepStrictEqual(
          tg.calls.map((call) => call.args),
          [
            ["auth", "status", "--json"],
            ["repo", "create", "repo", "--json"],
          ],
        );
      }).pipe(serve(tg));
    },
  );

  it.effect("rejects a different signed-in account before creating a repository", () => {
    const tg = fakeTg({
      "auth status --json": { stdout: JSON.stringify(signedIn) },
    });
    return Effect.gen(function* () {
      const provider = yield* TangledSourceControlProvider.make;
      const error = yield* provider
        .createRepository({ cwd: "/repo", repository: "someone-else/repo", visibility: "public" })
        .pipe(Effect.flip);
      assert.match(error.detail, /someone-else/u);
      assert.deepStrictEqual(
        tg.calls.map((call) => call.args),
        [["auth", "status", "--json"]],
      );
    }).pipe(serve(tg));
  });

  it.effect.each([
    { authenticated: false },
    { ...signedIn, status: "expired" },
    { ...signedIn, handle: "bob.example", did: "did:plc:bob" },
  ])("does not create when the signed-in owner cannot be confirmed: %j", (status) => {
    const tg = fakeTg({ "auth status --json": { stdout: JSON.stringify(status) } });
    return Effect.gen(function* () {
      const provider = yield* TangledSourceControlProvider.make;
      const error = yield* provider
        .createRepository({
          cwd: "/repo",
          repository: "alice.example/repo",
          visibility: "public",
        })
        .pipe(Effect.flip);
      assert.match(error.detail, /Cannot confirm/u);
      assert.deepStrictEqual(
        tg.calls.map((call) => call.args),
        [["auth", "status", "--json"]],
      );
    }).pipe(serve(tg));
  });

  it.effect("reads the default branch from git's own symref", () => {
    const gitCalls: Array<ReadonlyArray<string>> = [];
    const layer = TestSourceControlHost.layer({
      process: { run: () => Effect.die("tg must not run to read a default branch.") },
      git: {
        execute: (input) => {
          gitCalls.push(input.args);
          return Effect.succeed(
            TestSourceControlHost.processOutput("ref: refs/heads/trunk\tHEAD\nabc123\tHEAD\n"),
          );
        },
      },
    });
    return Effect.gen(function* () {
      const provider = yield* TangledSourceControlProvider.make;
      const branch = yield* provider.getDefaultBranch({ cwd: "/repo", context: REMOTE });
      assert.strictEqual(branch, "trunk");
      assert.deepStrictEqual(gitCalls, [["ls-remote", "--symref", "origin", "HEAD"]]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          TangledCli.layer.pipe(Layer.provideMerge(layer)),
          Layer.succeed(HttpClient.HttpClient, unusedHttpClient),
        ),
      ),
    );
  });

  it.effect("reports a git failure to list the remote's branches", () => {
    const layer = TestSourceControlHost.layer({
      git: {
        execute: () =>
          Effect.fail(
            new GitCommandError({
              operation: "execute",
              command: "git",
              cwd: "/repo",
              detail: "remote not found.",
            }),
          ),
      },
    });
    return Effect.gen(function* () {
      const provider = yield* TangledSourceControlProvider.make;
      const error = yield* provider
        .getDefaultBranch({ cwd: "/repo", context: REMOTE })
        .pipe(Effect.flip);
      assert.strictEqual(error.operation, "getDefaultBranch");
      assert.strictEqual(error.detail, "Tangled operation failed.");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          TangledCli.layer.pipe(Layer.provideMerge(layer)),
          Layer.succeed(HttpClient.HttpClient, unusedHttpClient),
        ),
      ),
    );
  });

  it.effect("find only the current branch's pull requests before applying the limit", () => {
    const oldPull = {
      rkey: "1",
      uri: "at://did:plc:repo/org.tangled.track.ticket/1",
      title: "Old PR",
      state: "closed",
      author: { did: "did:plc:alice", handle: "alice.example" },
      createdAt: "2026-10-12T12:00:00Z",
      updatedAt: "2026-10-12T12:00:00Z",
      commentCount: 0,
      sourceBranch: "test/pull-request",
      targetBranch: "main",
      labels: [],
      assignees: [],
    };
    const currentPull = {
      ...oldPull,
      rkey: "2",
      uri: "at://did:plc:repo/org.tangled.track.ticket/2",
      title: "Current PR",
      state: "open",
      createdAt: "2026-10-12T13:00:00Z",
      updatedAt: "2026-10-12T13:00:00Z",
      sourceBranch: "test/another-branch",
    };
    const tg = fakeTg({
      "pr list alice.example/repo --limit 1000 --json": {
        stdout: JSON.stringify({ items: [currentPull, oldPull], total: 2 }),
      },
      "pr list alice.example/repo --limit 1000 --state open --json": {
        stdout: JSON.stringify({ items: [currentPull, oldPull], total: 2 }),
      },
      "pipeline list alice.example/repo --limit 100 --json": { stdout: "[]" },
    });
    return Effect.gen(function* () {
      const provider = yield* TangledSourceControlProvider.make;
      const matches = yield* provider.listChangeRequests({
        cwd: "/repo",
        context: REMOTE,
        headSelector: "alice.example:test/another-branch",
        state: "all",
        limit: 1,
      });
      assert.deepStrictEqual(
        matches.map((pull) => [pull.number, pull.headRefName]),
        [[2, "test/another-branch"]],
      );
      assert.deepStrictEqual(
        yield* provider.listChangeRequests({
          cwd: "/repo",
          context: REMOTE,
          headSelector: "no-pr",
          state: "all",
        }),
        [],
      );
      assert.deepStrictEqual(
        yield* provider.listChangeRequests({
          cwd: "/repo",
          context: REMOTE,
          headSelector: "test/pull-request",
          state: "open",
        }),
        [],
      );
    }).pipe(serve(tg));
  });

  it.effect("still refuses to read or check out a pull request by number", () => {
    const tg = fakeTg({});
    return Effect.gen(function* () {
      const provider = yield* TangledSourceControlProvider.make;
      for (const call of [
        provider.getChangeRequest({ cwd: "/repo", context: REMOTE, reference: "19" }),
        provider.checkoutChangeRequest({ cwd: "/repo", context: REMOTE, reference: "19" }),
      ]) {
        const error = yield* call.pipe(Effect.flip);
        assert.match(error.detail, /tangled\.org/u);
      }
      assert.deepStrictEqual(tg.calls, []);
    }).pipe(serve(tg));
  });
});

describe("TangledCli configuration", () => {
  const runStatus = (tg: ReturnType<typeof fakeTg>) =>
    Effect.gen(function* () {
      const cli = yield* TangledCli.TangledCli;
      return yield* cli.runJson({
        cwd: "/repo",
        args: ["auth", "status"],
        schema: TangledCli.TangledAuthStatusSchema,
      });
    }).pipe(Effect.provide(TangledCli.layer.pipe(Layer.provideMerge(tg.layer))));

  it.effect("defaults to the current Tangled appview and knot", () => {
    const tg = fakeTg({
      "auth status --json": { stdout: JSON.stringify(signedIn) },
    });
    return runStatus(tg).pipe(
      Effect.map((status) => {
        assert.deepStrictEqual(status, signedIn);
      }),
      serve(tg),
    );
  });

  it.effect("lets a saved knot and appview override the defaults", () => {
    const runs: Array<{ readonly args: ReadonlyArray<string>; readonly env: unknown }> = [];
    const layer = TestSourceControlHost.layer({
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        sourceControlHosts: {
          ...DEFAULT_SERVER_SETTINGS.sourceControlHosts,
          tangled: { knot: "knot.example.com", appview: "https://appview.example.com" },
        },
      },
      process: {
        run: (input) => {
          runs.push({ args: input.args, env: input.env });
          return Effect.succeed(TestSourceControlHost.processOutput(JSON.stringify(signedIn)));
        },
      },
    });
    return Effect.gen(function* () {
      const cli = yield* TangledCli.TangledCli;
      yield* cli.runJson({
        cwd: "/repo",
        args: ["auth", "status"],
        schema: TangledCli.TangledAuthStatusSchema,
      });
      assert.deepStrictEqual(runs[0]?.args, ["auth", "status", "--json"]);
      assert.deepStrictEqual(runs[0]?.env, {
        TG_APPVIEW: "https://appview.example.com",
        TG_KNOT: "knot.example.com",
      });
    }).pipe(Effect.provide(TangledCli.layer.pipe(Layer.provideMerge(layer))));
  });

  it.effect("leaves a cleared field unset so tg falls back to its own config", () => {
    const runs: Array<{ readonly args: ReadonlyArray<string>; readonly env: unknown }> = [];
    const layer = TestSourceControlHost.layer({
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        sourceControlHosts: {
          ...DEFAULT_SERVER_SETTINGS.sourceControlHosts,
          tangled: { knot: "  ", appview: "" },
        },
      },
      process: {
        run: (input) => {
          runs.push({ args: input.args, env: input.env });
          return Effect.succeed(TestSourceControlHost.processOutput(JSON.stringify(signedIn)));
        },
      },
    });
    return Effect.gen(function* () {
      const cli = yield* TangledCli.TangledCli;
      yield* cli.runJson({
        cwd: "/repo",
        args: ["auth", "status"],
        schema: TangledCli.TangledAuthStatusSchema,
      });
      assert.deepStrictEqual(runs[0]?.args, ["auth", "status", "--json"]);
      assert.deepStrictEqual(runs[0]?.env, {});
    }).pipe(Effect.provide(TangledCli.layer.pipe(Layer.provideMerge(layer))));
  });

  it.effect("reports a signed-out CLI as an authentication failure", () => {
    const host = TestSourceControlHost.layer({
      process: {
        run: () =>
          Effect.succeed(
            TestSourceControlHost.processOutput("", {
              exitCode: ChildProcessSpawner.ExitCode(1),
              stderr: 'Error: not logged in; run "tg auth login" first',
            }),
          ),
      },
    });
    return Effect.gen(function* () {
      const cli = yield* TangledCli.TangledCli;
      const error = yield* cli
        .runJson({
          cwd: "/repo",
          args: ["auth", "status"],
          schema: TangledCli.TangledAuthStatusSchema,
        })
        .pipe(Effect.flip);
      assert.strictEqual(error.reason, "authentication");
      assert.match(error.detail, /tg auth login/u);
    }).pipe(Effect.provide(TangledCli.layer.pipe(Layer.provideMerge(host))));
  });

  it.effect("fails with a missing-tool error when tg is not on PATH", () => {
    const layer = TestSourceControlHost.layer({
      process: {
        run: () =>
          Effect.fail(
            new VcsProcessSpawnError({
              operation: "TangledCli.execute",
              command: "tg",
              cwd: "/repo",
              cause: new Error("spawn tg ENOENT"),
            }),
          ),
      },
    });
    return Effect.gen(function* () {
      const cli = yield* TangledCli.TangledCli;
      const error = yield* cli
        .runJson({
          cwd: "/repo",
          args: ["repo", "view", "alice.example/repo"],
          schema: TangledCli.TangledRepositorySchema,
        })
        .pipe(Effect.flip);
      assert.strictEqual(error.reason, "missing-cli");
      assert.match(error.detail, /not found on the server PATH/u);
      assert.match(error.detail, /`tg`/u);
    }).pipe(Effect.provide(TangledCli.layer.pipe(Layer.provideMerge(layer))));
  });
});

describe("TangledIssueTracker.resolveIssueScope", () => {
  it.effect("maps a repository DID to its owner/repo scope", () => {
    const tg = fakeTg({
      "repo view did:plc:repo --json": {
        stdout: JSON.stringify({
          name: "core",
          author: "tangled.org",
          repoDid: "did:plc:repo",
        }),
      },
    });
    return Effect.gen(function* () {
      const tracker = yield* TangledIssueTracker.make;
      const resolve = tracker.resolveIssueScope;
      assert.ok(resolve);
      assert.strictEqual(
        yield* resolve({ cwd: "/repo", host: "tangled.org", scope: "did:plc:repo" }),
        "tangled.org/core",
      );
    }).pipe(serve(tg));
  });
});
