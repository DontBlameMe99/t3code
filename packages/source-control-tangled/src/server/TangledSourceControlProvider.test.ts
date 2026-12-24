import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { GitCommandError } from "@t3tools/contracts/git";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { VcsProcessSpawnError } from "@t3tools/contracts/vcs";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HttpClient from "effect/http/HttpClient";
import type * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import * as TangledCli from "./TangledCli.ts";
import * as TangledSourceControlProvider from "./TangledSourceControlProvider.ts";

const context = (remoteUrl: string) =>
  ({
    provider: { kind: TangledSourceControlProvider.KIND, name: "Tangled", baseUrl: "tangled.org" },
    remoteName: "origin",
    remoteUrl,
  }) as const;

const REMOTE = context("git@tangled.org:alice.example/repo");
const unusedHttpClient = HttpClient.make(() => Effect.die("Unexpected HTTP request"));
const fileSystemLayer = Layer.succeed(
  FileSystem.FileSystem,
  FileSystem.makeNoop({ readFileString: () => Effect.succeed("PR body") }),
);

interface Route {
  readonly stdout: string;
  readonly stderr?: string;
  readonly exitCode?: number;
}

interface Call {
  readonly args: ReadonlyArray<string>;
  readonly template?: string;
  readonly stdin?: string;
}

/**
 * A `tangled` stand-in that answers from `routes`, keyed by the subcommand and its arguments.
 * Global config flags and the template flag are dropped before the key is read. Anything
 * unscripted dies, so an unexpected command is visible in the failure.
 */
function fakeTangled(routes: Readonly<Record<string, Route>>) {
  const calls: Array<Call> = [];
  const run: SourceControlHost.SourceControlHost["Service"]["process"]["run"] = (input) => {
    const args = [...input.args];
    const templateAt = args.indexOf("-T");
    const template = templateAt >= 0 ? args[templateAt + 1] : undefined;
    if (templateAt >= 0) args.splice(templateAt, 2);
    for (let index = args.indexOf("--config"); index >= 0; index = args.indexOf("--config")) {
      args.splice(index, 2);
    }
    calls.push({
      args,
      ...(template === undefined ? {} : { template }),
      ...(input.stdin === undefined ? {} : { stdin: input.stdin }),
    });
    const key =
      template !== undefined && template !== "json"
        ? `${args.join(" ")} [${template}]`
        : args.join(" ");
    const route = routes[key];
    if (route === undefined) return Effect.die(`Unexpected tangled ${key}`);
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
  (tangled: ReturnType<typeof fakeTangled>, client = unusedHttpClient) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provide(
        Layer.mergeAll(
          TangledCli.layer.pipe(Layer.provideMerge(tangled.layer)),
          fileSystemLayer,
          Layer.succeed(HttpClient.HttpClient, client),
        ),
      ),
    );

const login = {
  current: true,
  handle: "alice.example",
  did: "did:plc:alice",
  method: "oauth",
  via: "the default",
  valid: true,
  status: "valid",
};

const ticket = (input: {
  readonly rkey: string;
  readonly title: string;
  readonly state: string;
  readonly createdAt: string;
  readonly targetBranch?: string;
}) => ({
  uri: `at://did:plc:repo/org.tangled.track.ticket/${input.rkey}`,
  cid: `bafyrei-${input.rkey}`,
  state: input.state,
  author: { did: "did:plc:alice", handle: "alice.example" },
  value: {
    $type: "org.tangled.track.ticket",
    title: { $type: "org.tangled.markup.markdown#inline", text: input.title },
    createdAt: input.createdAt,
    ...(input.targetBranch ? { targetBranch: input.targetBranch } : {}),
  },
});

describe("TangledSourceControlProvider.parseAuth", () => {
  it("reads the signed-in account from tangled auth status", () => {
    const signedIn = TangledSourceControlProvider.parseAuth({
      stdout: JSON.stringify([login]),
      stderr: "",
      exitCode: ChildProcessSpawner.ExitCode(0),
    });
    assert.strictEqual(signedIn.status, "authenticated");
    assert.deepStrictEqual(signedIn.account, Option.some("alice.example"));
    assert.deepStrictEqual(signedIn.host, Option.some("tangled.org"));
  });

  it("reads an expired saved session as unauthenticated", () => {
    const expired = TangledSourceControlProvider.parseAuth({
      stdout: JSON.stringify([{ ...login, valid: false, status: "expired" }]),
      stderr: "",
      exitCode: ChildProcessSpawner.ExitCode(0),
    });
    assert.strictEqual(expired.status, "unauthenticated");
  });

  it("reads a signed-out CLI as unauthenticated, and unreadable output as unknown", () => {
    const signedOut = TangledSourceControlProvider.parseAuth({
      stdout: "",
      stderr: "Error: Not logged in; run `tangled auth login <handle>`",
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
  it("probes the tangled binary on PATH the way other CLI hosts do", () => {
    const { discovery } = TangledSourceControlProvider;
    assert.strictEqual(discovery.type, "cli");
    assert.strictEqual(discovery.executable, "tangled");
    assert.deepStrictEqual(discovery.versionArgs, ["--version"]);
    assert.deepStrictEqual(discovery.authArgs, ["auth", "status", "-T", "json"]);
    assert.strictEqual(discovery.label, "Tangled");
  });

  it("recognizes a custom knot remote through tangled repo view", () => {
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
    const refined = discovery.refineUnknownRemote?.({
      cwd: "/repo",
      context,
      auth: {
        stdout: "website\n",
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
          stderr: "Error: Repository `website` of `did:plc:owner` was not found",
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
          stderr: "Error: not a Tangled repository",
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

  it.effect("creates a pull request with the body on stdin", () => {
    const tangled = fakeTangled({
      "pull create --title Add a thing --body - --from feature --to main -R alice.example/repo": {
        stdout: "",
      },
    });
    return create().pipe(
      Effect.map(() => {
        assert.deepStrictEqual(tangled.calls, [
          {
            args: [
              "pull",
              "create",
              "--title",
              "Add a thing",
              "--body",
              "-",
              "--from",
              "feature",
              "--to",
              "main",
              "-R",
              "alice.example/repo",
            ],
            stdin: "PR body",
          },
        ]);
      }),
      serve(tangled),
    );
  });

  it.effect("creates from a DID remote without passing -R, which takes no DID", () => {
    const tangled = fakeTangled({
      "pull create --title Add a thing --body - --from feature --to main": { stdout: "" },
    });
    return create({
      context: context("git@tangled.org:did:plc:4ygmvhvc6kw3w7j4fmd4eiqp"),
    }).pipe(
      Effect.map(() => {
        assert.ok(!tangled.calls[0]?.args.includes("-R"));
      }),
      serve(tangled),
    );
  });

  it.effect("refuses a fork source repository the CLI cannot name", () => {
    const tangled = fakeTangled({});
    return create({
      target: { refName: "main", repository: "alice.example/repo" },
      source: { refName: "feature", repository: "bob.example/repo" },
    }).pipe(
      Effect.flip,
      Effect.map((error) => {
        assert.match(error.detail, /cannot name a fork's source repository/u);
        assert.deepStrictEqual(tangled.calls, []);
      }),
      serve(tangled),
    );
  });

  it.effect("refuses an owner-qualified head selector from another account", () => {
    const tangled = fakeTangled({});
    return create({ headSelector: "bob.example:feature" }).pipe(
      Effect.flip,
      Effect.map((error) => {
        assert.match(error.detail, /bob\.example's fork/u);
        assert.deepStrictEqual(tangled.calls, []);
      }),
      serve(tangled),
    );
  });

  it.effect("reports what tangled said when the pull request itself fails", () => {
    const tangled = fakeTangled({
      "pull create --title Add a thing --body - --from feature --to main -R alice.example/repo": {
        stdout: "",
        stderr: "Error: branch feature has no commits ahead of main",
        exitCode: 1,
      },
    });
    return create().pipe(
      Effect.flip,
      Effect.map((error) => {
        assert.match(error.detail, /no commits ahead/u);
        assert.strictEqual(error.command, "tangled");
      }),
      serve(tangled),
    );
  });
});

describe("TangledSourceControlProvider.make", () => {
  it.effect("returns clone URLs for the repository the remote names", () => {
    const tangled = fakeTangled({
      "repo view -R alice.example/repo": { stdout: JSON.stringify({ name: "repo" }) },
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
        tangled.calls.map((call) => call.args),
        [["repo", "view", "-R", "alice.example/repo"]],
      );
    }).pipe(serve(tangled));
  });

  it.effect("accepts a repository DID remote without asking tangled to resolve it", () => {
    const tangled = fakeTangled({});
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
      assert.deepStrictEqual(tangled.calls, []);
    }).pipe(serve(tangled));
  });

  it.effect("reports what tangled said when the repository does not resolve", () => {
    const tangled = fakeTangled({
      "repo view -R alice.example/missing": {
        stdout: "",
        stderr: 'Error: repo "missing" not found for handle "alice.example"',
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
      assert.strictEqual(error.command, "tangled");
      assert.match(error.detail, /not found for handle/u);
    }).pipe(serve(tangled));
  });

  it.effect.each(["alice.example", "did:plc:alice"])(
    "creates a repository for the confirmed owner %s",
    (owner) => {
      const tangled = fakeTangled({
        "auth status": { stdout: JSON.stringify([login]) },
        "repo create repo": { stdout: JSON.stringify({ name: "repo" }) },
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
          tangled.calls.map((call) => call.args),
          [
            ["auth", "status"],
            ["repo", "create", "repo"],
          ],
        );
      }).pipe(serve(tangled));
    },
  );

  it.effect("rejects a different signed-in account before creating a repository", () => {
    const tangled = fakeTangled({
      "auth status": { stdout: JSON.stringify([login]) },
    });
    return Effect.gen(function* () {
      const provider = yield* TangledSourceControlProvider.make;
      const error = yield* provider
        .createRepository({ cwd: "/repo", repository: "someone-else/repo", visibility: "public" })
        .pipe(Effect.flip);
      assert.match(error.detail, /someone-else/u);
      assert.deepStrictEqual(
        tangled.calls.map((call) => call.args),
        [["auth", "status"]],
      );
    }).pipe(serve(tangled));
  });

  it.effect.each([
    [],
    [{ ...login, valid: false, status: "expired" }],
    [{ ...login, handle: "bob.example", did: "did:plc:bob" }],
  ])("does not create when the signed-in owner cannot be confirmed: %j", (logins) => {
    const tangled = fakeTangled({ "auth status": { stdout: JSON.stringify(logins) } });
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
        tangled.calls.map((call) => call.args),
        [["auth", "status"]],
      );
    }).pipe(serve(tangled));
  });

  it.effect("reads the default branch from git's own symref", () => {
    const gitCalls: Array<ReadonlyArray<string>> = [];
    const layer = TestSourceControlHost.layer({
      process: { run: () => Effect.die("tangled must not run to read a default branch.") },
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
          fileSystemLayer,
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
          fileSystemLayer,
          Layer.succeed(HttpClient.HttpClient, unusedHttpClient),
        ),
      ),
    );
  });

  it.effect("find only the current branch's pull requests before applying the limit", () => {
    const oldPull = ticket({
      rkey: "1",
      title: "Old PR",
      state: "closed",
      createdAt: "2026-10-12T12:00:00Z",
      targetBranch: "main",
    });
    const currentPull = ticket({
      rkey: "2",
      title: "Current PR",
      state: "open",
      createdAt: "2026-10-12T13:00:00Z",
      targetBranch: "main",
    });
    const tangled = fakeTangled({
      "pull list -R alice.example/repo --state all --limit 1000": {
        stdout: JSON.stringify([oldPull, currentPull]),
      },
      "pull view 1 -R alice.example/repo --no-patch [json(source_branch)]": {
        stdout: JSON.stringify("test/pull-request"),
      },
      "pull view 2 -R alice.example/repo --no-patch [json(source_branch)]": {
        stdout: JSON.stringify("test/another-branch"),
      },
      "pipeline list -R alice.example/repo -L 100": { stdout: "[]" },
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
    }).pipe(serve(tangled));
  });

  it.effect("still refuses to read or check out a pull request by number", () => {
    const tangled = fakeTangled({});
    return Effect.gen(function* () {
      const provider = yield* TangledSourceControlProvider.make;
      for (const call of [
        provider.getChangeRequest({ cwd: "/repo", context: REMOTE, reference: "19" }),
        provider.checkoutChangeRequest({ cwd: "/repo", context: REMOTE, reference: "19" }),
      ]) {
        const error = yield* call.pipe(Effect.flip);
        assert.match(error.detail, /tangled\.org/u);
      }
      assert.deepStrictEqual(tangled.calls, []);
    }).pipe(serve(tangled));
  });
});

describe("TangledCli configuration", () => {
  const runStatus = (tangled: ReturnType<typeof fakeTangled>) =>
    Effect.gen(function* () {
      const cli = yield* TangledCli.TangledCli;
      return yield* cli.runJson({
        cwd: "/repo",
        args: ["auth", "status"],
        schema: TangledCli.TangledAuthStatusSchema,
      });
    }).pipe(Effect.provide(TangledCli.layer.pipe(Layer.provideMerge(tangled.layer))));

  it.effect("defaults to the current Tangled appview and knot", () => {
    const tangled = fakeTangled({
      "auth status": { stdout: JSON.stringify([login]) },
    });
    return runStatus(tangled).pipe(
      Effect.map((status) => {
        assert.deepStrictEqual(status, [login]);
      }),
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
          return Effect.succeed(TestSourceControlHost.processOutput(JSON.stringify([login])));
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
      assert.deepStrictEqual(runs[0]?.args, [
        "--config",
        "repo.default-knot=knot.example.com",
        "auth",
        "status",
        "-T",
        "json",
      ]);
      assert.deepStrictEqual(runs[0]?.env, {
        TANGLED_APPVIEW: "https://appview.example.com",
      });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(TangledCli.layer.pipe(Layer.provideMerge(layer)), fileSystemLayer),
      ),
    );
  });

  it.effect("leaves a cleared field unset so tangled falls back to its own config", () => {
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
          return Effect.succeed(TestSourceControlHost.processOutput(JSON.stringify([login])));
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
      assert.deepStrictEqual(runs[0]?.args, ["auth", "status", "-T", "json"]);
      assert.deepStrictEqual(runs[0]?.env, {});
    }).pipe(
      Effect.provide(
        Layer.mergeAll(TangledCli.layer.pipe(Layer.provideMerge(layer)), fileSystemLayer),
      ),
    );
  });

  it.effect("reports a signed-out CLI as an authentication failure", () => {
    const host = TestSourceControlHost.layer({
      process: {
        run: () =>
          Effect.succeed(
            TestSourceControlHost.processOutput("", {
              exitCode: ChildProcessSpawner.ExitCode(1),
              stderr: "Error: Not logged in; run `tangled auth login <handle>`",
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
      assert.match(error.detail, /tangled auth login/u);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(TangledCli.layer.pipe(Layer.provideMerge(host)), fileSystemLayer),
      ),
    );
  });

  it.effect("fails with a missing-tool error when tangled is not on PATH", () => {
    const layer = TestSourceControlHost.layer({
      process: {
        run: () =>
          Effect.fail(
            new VcsProcessSpawnError({
              operation: "TangledCli.execute",
              command: "tangled",
              cwd: "/repo",
              cause: new Error("spawn tangled ENOENT"),
            }),
          ),
      },
    });
    return Effect.gen(function* () {
      const cli = yield* TangledCli.TangledCli;
      const error = yield* cli
        .runJson({
          cwd: "/repo",
          args: ["repo", "view", "-R", "alice.example/repo"],
          schema: TangledCli.TangledRepositorySchema,
        })
        .pipe(Effect.flip);
      assert.strictEqual(error.reason, "missing-cli");
      assert.match(error.detail, /not found on the server PATH/u);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(TangledCli.layer.pipe(Layer.provideMerge(layer)), fileSystemLayer),
      ),
    );
  });
});
