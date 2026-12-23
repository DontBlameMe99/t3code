import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient } from "effect/http";
import type * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as Host from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Cli from "./TangledCli.ts";
import * as Provider from "./TangledPullRequestProvider.ts";
import { ChildProcessSpawner } from "effect/process";

interface Route {
  readonly stdout: string;
  readonly stderr?: string;
  readonly exitCode?: number;
}

function fakeTangled(routes: Readonly<Record<string, Route>>) {
  const calls: Array<ReadonlyArray<string>> = [];
  const run: SourceControlHost.SourceControlHost["Service"]["process"]["run"] = (input) => {
    const args = [...input.args];
    const templateAt = args.indexOf("-T");
    const template = templateAt >= 0 ? args[templateAt + 1] : "json";
    if (templateAt >= 0) args.splice(templateAt, 2);
    for (let index = args.indexOf("--config"); index >= 0; index = args.indexOf("--config")) {
      args.splice(index, 2);
    }
    const key =
      template !== undefined && template !== "json"
        ? `${args.join(" ")} [${template}]`
        : args.join(" ");
    calls.push(args);
    const route = routes[key];
    if (route === undefined) return Effect.die(`Unexpected tangled ${key}`);
    return Effect.succeed(
      Host.processOutput(route.stdout, {
        stderr: route.stderr ?? "",
        exitCode: ChildProcessSpawner.ExitCode(route.exitCode ?? 0),
      }),
    );
  };
  return {
    calls,
    layer: Host.layer({ process: { run } }),
  };
}

const signedIn = [
  {
    current: true,
    handle: "alice.example",
    did: "did:plc:alice",
    method: "oauth",
    via: "the default",
    valid: true,
    status: "valid",
  },
];

it.effect.each([
  "Error: failed to refresh OAuth tokens: token refresh failed: invalid_grant",
  "Error: Not logged in; run `tangled auth login <handle>`",
])("preserves authentication failures: %s", (stderr) => {
  const host = Host.layer({
    process: {
      run: () =>
        Effect.succeed(
          Host.processOutput("", {
            exitCode: ChildProcessSpawner.ExitCode(1),
            stderr,
          }),
        ),
    },
  });
  const client = HttpClient.make(() => Effect.die("No HTTP request is expected"));
  return Effect.gen(function* () {
    const provider = yield* Provider.make;
    const error = yield* provider
      .getViewer({ cwd: "/repo", host: "tangled.org" })
      .pipe(Effect.flip);
    assert.strictEqual(error.reason, "unauthenticated");
    assert.match(error.detail, /tangled auth login/u);
  }).pipe(
    Effect.provide(Cli.layer.pipe(Layer.provideMerge(host))),
    Effect.provideService(HttpClient.HttpClient, client),
  );
});

it.effect("reports an empty account list as unauthenticated when reading the viewer", () => {
  const host = Host.layer({
    process: { run: () => Effect.succeed(Host.processOutput("[]")) },
  });
  const client = HttpClient.make(() => Effect.die("No HTTP request is expected"));
  return Effect.gen(function* () {
    const provider = yield* Provider.make;
    const error = yield* provider
      .getViewer({ cwd: "/repo", host: "tangled.org" })
      .pipe(Effect.flip);
    assert.strictEqual(error.reason, "unauthenticated");
    assert.match(error.detail, /tangled auth login/u);
  }).pipe(
    Effect.provide(Cli.layer.pipe(Layer.provideMerge(host))),
    Effect.provideService(HttpClient.HttpClient, client),
  );
});

it.effect("reads the signed-in account as the viewer", () => {
  const tangled = fakeTangled({ "auth status": { stdout: JSON.stringify(signedIn) } });
  const client = HttpClient.make(() => Effect.die("No HTTP request is expected"));
  return Effect.gen(function* () {
    const provider = yield* Provider.make;
    const viewer = yield* provider.getViewer({ cwd: "/repo", host: "tangled.org" });
    assert.strictEqual(viewer, "alice.example");
  }).pipe(
    Effect.provide(Cli.layer.pipe(Layer.provideMerge(tangled.layer))),
    Effect.provideService(HttpClient.HttpClient, client),
  );
});

const ticket = (input: {
  readonly rkey: string;
  readonly title: string;
  readonly state: string;
  readonly createdAt: string;
  readonly targetBranch?: string;
  readonly handle?: string;
}) => ({
  uri: `at://did:plc:repo/org.tangled.track.ticket/${input.rkey}`,
  cid: `bafyrei-${input.rkey}`,
  state: input.state,
  author: { did: "did:plc:alice", ...(input.handle ? { handle: input.handle } : {}) },
  value: {
    $type: "org.tangled.track.ticket",
    title: { $type: "org.tangled.markup.markdown#inline", text: input.title },
    createdAt: input.createdAt,
    ...(input.targetBranch ? { targetBranch: input.targetBranch } : {}),
  },
});

it.effect("lists numeric ticket keys with their patch source branches", () => {
  const older = ticket({
    rkey: "9",
    title: "Same title",
    state: "open",
    createdAt: "2026-10-12T12:00:00Z",
    targetBranch: "main",
    handle: "alice.example",
  });
  const newest = {
    ...ticket({
      rkey: "11",
      title: "Same title",
      state: "closed",
      createdAt: "2026-10-13T12:00:00Z",
      targetBranch: "main",
      handle: "alice.example",
    }),
  };
  const tangled = fakeTangled({
    "pull list -R did:plc:repo --state all --limit 1000": {
      stdout: JSON.stringify([newest, older]),
    },
    "pull view 11 -R did:plc:repo --no-patch [json(source_branch)]": {
      stdout: JSON.stringify("current"),
    },
    "pull view 9 -R did:plc:repo --no-patch [json(source_branch)]": {
      stdout: JSON.stringify("old"),
    },
    "pull view 11 -R did:plc:repo --no-patch --comments": {
      stdout: JSON.stringify({
        ...newest,
        value: {
          ...newest.value,
          body: { $type: "org.tangled.markup.markdown", text: "Actual PR description" },
        },
        comments: [{ uri: "at://x/comment/1" }, { uri: "at://x/comment/2" }],
      }),
    },
  });
  const client = HttpClient.make(() => Effect.die("Ticket numbers require no HTML lookup"));
  return Effect.gen(function* () {
    const provider = yield* Provider.make;
    const reference = {
      cwd: "/repo",
      host: "tangled.org",
      repository: "did:plc:repo",
      number: 11,
    };
    const list = yield* provider.listChangeRequests({
      ...reference,
      state: "all",
      involvement: "all",
      viewer: "alice.example",
      limit: 10,
    });
    assert.deepStrictEqual(
      list.items.map((pull) => [pull.number, pull.url, pull.headBranch]),
      [
        [11, "https://tangled.org/did:plc:repo/pulls/11", "current"],
        [9, "https://tangled.org/did:plc:repo/pulls/9", "old"],
      ],
    );
    const newestOnly = yield* provider.listChangeRequests({
      ...reference,
      state: "all",
      involvement: "all",
      viewer: "alice.example",
      limit: 1,
    });
    assert.deepStrictEqual(
      newestOnly.items.map((pull) => pull.number),
      [11],
    );
    const detail = yield* provider.getChangeRequest(reference);
    assert.strictEqual(detail.body, "Actual PR description");
    assert.strictEqual(detail.number, 11);
    assert.strictEqual(detail.state, "closed");
    const activity = yield* provider.getChangeRequestActivity(reference);
    assert.strictEqual(activity.commentCount, 2);
    assert.strictEqual(activity.commentsTruncated, true);
  }).pipe(
    Effect.provide(Cli.layer.pipe(Layer.provideMerge(tangled.layer))),
    Effect.provideService(HttpClient.HttpClient, client),
  );
});

it.effect("parses fork source branches and marks the pull request as cross-repository", () => {
  const pull = ticket({
    rkey: "12",
    title: "Forked PR",
    state: "completed",
    createdAt: "2026-10-14T12:00:00Z",
    targetBranch: "main",
    handle: "alice.example",
  });
  const tangled = fakeTangled({
    "pull list -R alice.example/repo --state all --limit 1000": {
      stdout: JSON.stringify([pull]),
    },
    "pull view 12 -R alice.example/repo --no-patch [json(source_branch)]": {
      stdout: JSON.stringify("bob.example/repo:feature/fork"),
    },
  });
  const client = HttpClient.make(() => Effect.die("No HTTP request is expected"));
  return Effect.gen(function* () {
    const provider = yield* Provider.make;
    const list = yield* provider.listChangeRequests({
      cwd: "/repo",
      host: "tangled.org",
      repository: "alice.example/repo",
      state: "all",
      involvement: "all",
      viewer: "alice.example",
      limit: 10,
    });
    assert.strictEqual(list.items[0]?.headBranch, "feature/fork");
    assert.strictEqual(list.items[0]?.headRepositoryNameWithOwner, "bob.example/repo");
    assert.strictEqual(list.items[0]?.state, "merged");
  }).pipe(
    Effect.provide(Cli.layer.pipe(Layer.provideMerge(tangled.layer))),
    Effect.provideService(HttpClient.HttpClient, client),
  );
});
