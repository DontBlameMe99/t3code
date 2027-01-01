import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as Host from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Cli from "./TangledCli.ts";
import * as Provider from "./TangledPullRequestProvider.ts";

interface Route {
  readonly stdout: string;
  readonly stderr?: string;
  readonly exitCode?: number;
  readonly truncated?: boolean;
}

function fakeTg(routes: Readonly<Record<string, Route>>) {
  const calls: Array<ReadonlyArray<string>> = [];
  const run: SourceControlHost.SourceControlHost["Service"]["process"]["run"] = (input) => {
    const args = [...input.args];
    calls.push(args);
    const key = args.join(" ");
    const route = routes[key];
    if (route === undefined) return Effect.die(`Unexpected tg ${key}`);
    const maxOutputBytes = input.maxOutputBytes ?? Number.POSITIVE_INFINITY;
    const bytes = Buffer.from(route.stdout);
    const truncated = route.truncated === true || bytes.byteLength > maxOutputBytes;
    return Effect.succeed({
      ...Host.processOutput(
        route.truncated === true
          ? route.stdout
          : truncated
            ? bytes.subarray(0, maxOutputBytes).toString("utf8")
            : route.stdout,
        {
          stderr: route.stderr ?? "",
          exitCode: ChildProcessSpawner.ExitCode(route.exitCode ?? 0),
        },
      ),
      stdoutTruncated: truncated,
    });
  };
  return {
    calls,
    layer: Host.layer({ process: { run } }),
  };
}

const signedIn = {
  authenticated: true,
  status: "active",
  did: "did:plc:alice",
  handle: "alice.example",
};

it.effect.each([
  'Error: not logged in; run "tg auth login" first',
  "Error: failed to refresh OAuth tokens: token refresh failed: invalid_grant",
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
  return Effect.gen(function* () {
    const provider = yield* Provider.make;
    const error = yield* provider
      .getViewer({ cwd: "/repo", host: "tangled.org" })
      .pipe(Effect.flip);
    assert.strictEqual(error.reason, "unauthenticated");
    assert.match(error.detail, /tg auth login/u);
  }).pipe(Effect.provide(Cli.layer.pipe(Layer.provideMerge(host))));
});

it.effect("reports a signed-out account status as unauthenticated when reading the viewer", () => {
  const host = Host.layer({
    process: {
      run: () => Effect.succeed(Host.processOutput(JSON.stringify({ authenticated: false }))),
    },
  });
  return Effect.gen(function* () {
    const provider = yield* Provider.make;
    const error = yield* provider
      .getViewer({ cwd: "/repo", host: "tangled.org" })
      .pipe(Effect.flip);
    assert.strictEqual(error.reason, "unauthenticated");
    assert.match(error.detail, /tg auth login/u);
  }).pipe(Effect.provide(Cli.layer.pipe(Layer.provideMerge(host))));
});

it.effect("reads the signed-in account as the viewer", () => {
  const tg = fakeTg({ "auth status --json": { stdout: JSON.stringify(signedIn) } });
  return Effect.gen(function* () {
    const provider = yield* Provider.make;
    const viewer = yield* provider.getViewer({ cwd: "/repo", host: "tangled.org" });
    assert.strictEqual(viewer, "alice.example");
  }).pipe(Effect.provide(Cli.layer.pipe(Layer.provideMerge(tg.layer))));
});

it.effect("reads tg pull requests, checks, comments, and diffs", () => {
  const uri = "at://did:plc:repo/org.tangled.track.ticket/11";
  const older = {
    rkey: "9",
    uri: "at://did:plc:repo/org.tangled.track.ticket/9",
    title: "Same title",
    state: "open",
    author: { did: "did:plc:alice", handle: "alice.example" },
    createdAt: "2026-10-12T12:00:00Z",
    updatedAt: "2026-10-12T12:00:00Z",
    commentCount: 0,
    sourceBranch: "old",
    targetBranch: "main",
    head: "oldsha",
    roundCount: 1,
    labels: [],
    assignees: [],
  };
  const newest = {
    ...older,
    rkey: "11",
    uri,
    state: "closed",
    createdAt: "2026-10-13T12:00:00Z",
    updatedAt: "2026-10-13T12:00:00Z",
    sourceBranch: "current",
    head: "headsha",
  };
  const pipeline = {
    id: "pipeline-1",
    commit: "headsha",
    createdAt: "2026-10-13T12:00:00Z",
    trigger: { pull: uri, action: "opened" },
    workflows: [
      { id: "lint", name: "Lint", status: "success" },
      { id: "test", name: "Test", status: "running" },
    ],
  };
  const view = {
    cid: "bafy-view",
    uri,
    rkey: "11",
    title: "Same title",
    state: "closed",
    body: "Actual PR description",
    author: { did: "did:plc:alice", handle: "alice.example" },
    createdAt: "2026-10-13T12:00:00Z",
    sourceBranch: "current",
    targetBranch: "main",
    head: "headsha",
    roundCount: 1,
    labels: [],
    assignees: [],
    comments: [
      {
        rkey: "3",
        uri: "at://x/comment/1",
        author: { did: "did:plc:bob", handle: "bob.example" },
        body: "First comment",
        createdAt: "2026-10-13T12:05:00Z",
      },
      {
        rkey: "4",
        uri: "at://x/comment/2",
        author: { did: "did:plc:carol", handle: "carol.example" },
        body: "Second comment",
        createdAt: "2026-10-13T12:06:00Z",
      },
    ],
    pipelines: [pipeline],
  };
  const patch = "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new\n";
  const tg = fakeTg({
    "pr list did:plc:repo --limit 1000 --json": {
      stdout: JSON.stringify({ items: [newest, older], total: 2 }),
    },
    "pr view 11 -R did:plc:repo --comments --checks --json": {
      stdout: JSON.stringify(view),
    },
    "pr view 11 -R did:plc:repo --comments --json": {
      stdout: JSON.stringify(view),
    },
    "pr view 11 -R did:plc:repo --json": {
      stdout: JSON.stringify(view),
    },
    "pr diff 11 -R did:plc:repo --no-pager --color=never": {
      stdout: patch,
    },
    "pr checks 11 -R did:plc:repo --json": {
      stdout: JSON.stringify([pipeline]),
    },
    "pipeline list did:plc:repo --limit 100 --json": {
      stdout: JSON.stringify([pipeline]),
    },
    "pr close 11 -R did:plc:repo": { stdout: "" },
    "pr comment 11 -R did:plc:repo --body A comment": { stdout: "" },
  });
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
    assert.strictEqual(list.items[0]?.checksState, "pending");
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
    assert.strictEqual(detail.changedFiles, 1);
    assert.strictEqual(detail.additions, 1);
    assert.strictEqual(detail.deletions, 1);
    assert.strictEqual(detail.headSha, "headsha");
    assert.strictEqual(typeof detail.closedAt, "string");
    assert.strictEqual(detail.mergedAt, null);
    assert.deepStrictEqual(
      detail.checks.map((check) => [check.name, check.status]),
      [
        ["Lint", "success"],
        ["Test", "pending"],
      ],
    );
    assert.strictEqual(detail.checksState, "pending");
    const readChecks = provider.getChangeRequestChecks;
    assert(readChecks !== undefined);
    const checks = yield* readChecks(reference);
    assert.strictEqual(checks.state, "closed");
    assert.deepStrictEqual(
      checks.checks.map((check) => [check.name, check.status]),
      [
        ["Lint", "success"],
        ["Test", "pending"],
      ],
    );
    const activity = yield* provider.getChangeRequestActivity(reference);
    assert.strictEqual(activity.commentCount, 2);
    assert.strictEqual(activity.commentsTruncated, false);
    assert.deepStrictEqual(
      activity.comments.map((comment) => [comment.id, comment.body, comment.author?.login]),
      [
        ["at://x/comment/1", "First comment", "bob.example"],
        ["at://x/comment/2", "Second comment", "carol.example"],
      ],
    );
    assert.strictEqual(activity.overviewThreads?.length, 2);
    const diff = yield* provider.getDiff(reference);
    assert.strictEqual(diff.patch, patch);
    assert.strictEqual(diff.truncated, false);
    const summary = yield* provider.runAction({ ...reference, action: "close" });
    assert.strictEqual(summary?.state, "closed");
    yield* provider.comment({ ...reference, body: "A comment" });
  }).pipe(Effect.provide(Cli.layer.pipe(Layer.provideMerge(tg.layer))));
});

it.effect("strips large binary diff payloads from pull requests", () => {
  const pull = {
    rkey: "13",
    uri: "at://did:plc:repo/org.tangled.track.ticket/13",
    title: "Large binary patch",
    state: "open",
    author: { did: "did:plc:alice", handle: "alice.example" },
    createdAt: "2026-10-14T12:00:00Z",
    updatedAt: "2026-10-14T12:00:00Z",
    commentCount: 0,
    sourceBranch: "feature",
    targetBranch: "main",
    head: "headsha",
    labels: [],
    assignees: [],
  };
  const view = { ...pull, body: "", comments: [] };
  const patch = `diff --git a/helper b/helper\nindex 1111111..2222222 100755\nGIT binary patch\nliteral 10\n${"z".repeat(9_000_000)}\n\ndiff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new\n`;
  const tg = fakeTg({
    "pr view 13 -R alice.example/repo --comments --checks --json": {
      stdout: JSON.stringify(view),
    },
    "pr view 13 -R alice.example/repo --json": {
      stdout: JSON.stringify(view),
    },
    "pr diff 13 -R alice.example/repo --no-pager --color=never": {
      stdout: patch,
    },
  });
  return Effect.gen(function* () {
    const provider = yield* Provider.make;
    const reference = {
      cwd: "/repo",
      host: "tangled.org",
      repository: "alice.example/repo",
      number: 13,
    };
    const detail = yield* provider.getChangeRequest(reference);
    assert.strictEqual(detail.changedFiles, 2);
    assert.strictEqual(detail.additions, 1);
    assert.strictEqual(detail.deletions, 1);
    const diff = yield* provider.getDiff(reference);
    assert.strictEqual(diff.truncated, false);
    assert.include(diff.patch, "Binary files a/helper and b/helper differ");
    assert.include(diff.patch, "+new");
    assert.notInclude(diff.patch, "GIT binary patch");
    assert.isBelow(diff.patch.length, 1_000);
  }).pipe(Effect.provide(Cli.layer.pipe(Layer.provideMerge(tg.layer))));
});

it.effect("returns a truncated diff when the raw patch hits the output limit", () => {
  const pull = {
    rkey: "14",
    uri: "at://did:plc:repo/org.tangled.track.ticket/14",
    title: "Diff over the cap",
    state: "open",
    author: { did: "did:plc:alice", handle: "alice.example" },
    createdAt: "2026-10-14T12:00:00Z",
    updatedAt: "2026-10-14T12:00:00Z",
    commentCount: 0,
    sourceBranch: "feature",
    targetBranch: "main",
    head: "headsha",
    labels: [],
    assignees: [],
  };
  const view = { ...pull, body: "", comments: [] };
  const patch = "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new\n";
  const tg = fakeTg({
    "pr view 14 -R alice.example/repo --comments --checks --json": {
      stdout: JSON.stringify(view),
    },
    "pr view 14 -R alice.example/repo --json": {
      stdout: JSON.stringify(view),
    },
    "pr diff 14 -R alice.example/repo --no-pager --color=never": {
      stdout: patch,
      truncated: true,
    },
  });
  return Effect.gen(function* () {
    const provider = yield* Provider.make;
    const reference = {
      cwd: "/repo",
      host: "tangled.org",
      repository: "alice.example/repo",
      number: 14,
    };
    const detail = yield* provider.getChangeRequest(reference);
    assert.strictEqual(detail.changedFiles, 1);
    const diff = yield* provider.getDiff(reference);
    assert.strictEqual(diff.truncated, true);
    assert.include(diff.patch, "+new");
  }).pipe(Effect.provide(Cli.layer.pipe(Layer.provideMerge(tg.layer))));
});

it.effect("reads a merged pull request's source branch", () => {
  const pull = {
    rkey: "12",
    uri: "at://did:plc:repo/org.tangled.track.ticket/12",
    title: "Forked PR",
    state: "merged",
    author: { did: "did:plc:alice", handle: "alice.example" },
    createdAt: "2026-10-14T12:00:00Z",
    updatedAt: "2026-10-14T12:00:00Z",
    commentCount: 0,
    sourceBranch: "feature/fork",
    targetBranch: "main",
    labels: [],
    assignees: [],
  };
  const tg = fakeTg({
    "pr list alice.example/repo --limit 1000 --json": {
      stdout: JSON.stringify({ items: [pull], total: 1 }),
    },
    "pipeline list alice.example/repo --limit 100 --json": { stdout: "[]" },
  });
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
    assert.strictEqual(list.items[0]?.state, "merged");
  }).pipe(Effect.provide(Cli.layer.pipe(Layer.provideMerge(tg.layer))));
});

it.effect("sends edits, comments, reruns, and merges through tg", () => {
  const pull = {
    rkey: "11",
    uri: "at://did:plc:repo/org.tangled.track.ticket/11",
    title: "A PR",
    state: "open",
    author: { did: "did:plc:alice", handle: "alice.example" },
    createdAt: "2026-10-14T12:00:00Z",
    updatedAt: "2026-10-14T12:00:00Z",
    commentCount: 0,
    sourceBranch: "feature",
    targetBranch: "main",
    labels: [],
    assignees: [],
  };
  const view = {
    ...pull,
    body: "",
    comments: [],
  };
  const tg = fakeTg({
    "pr list alice.example/repo --limit 1000 --json": {
      stdout: JSON.stringify({ items: [pull], total: 1 }),
    },
    "pr view 11 -R alice.example/repo --json": { stdout: JSON.stringify(view) },
    "pr merge 11 -R alice.example/repo --squash": { stdout: "" },
    "pr edit 11 -R alice.example/repo --title New title --body New body": { stdout: "" },
    "pr comment 11 -R alice.example/repo --body Hello": { stdout: "" },
    "comment edit at://x/comment/1 -R alice.example/repo --body Edited": { stdout: "" },
    "pipeline retry pipeline-1 -w test -R alice.example/repo": { stdout: "" },
  });
  return Effect.gen(function* () {
    const provider = yield* Provider.make;
    const reference = {
      cwd: "/repo",
      host: "tangled.org",
      repository: "alice.example/repo",
      number: 11,
    };
    yield* provider.runAction({ ...reference, action: "merge", mergeMethod: "squash" });
    const updateChangeRequest = provider.updateChangeRequest;
    assert(updateChangeRequest !== undefined);
    yield* updateChangeRequest({ ...reference, title: "New title", body: "New body" });
    yield* provider.comment({ ...reference, body: "Hello" });
    const updateComment = provider.updateComment;
    assert(updateComment !== undefined);
    yield* updateComment({
      ...reference,
      commentId: "at://x/comment/1",
      kind: "issue-comment",
      body: "Edited",
    });
    const rerunChecks = provider.rerunChecks;
    assert(rerunChecks !== undefined);
    assert.deepStrictEqual(
      yield* rerunChecks({
        ...reference,
        checks: [
          { name: "Test", url: null, nativeId: "pipeline-1/test" },
          { name: "No native", url: null },
        ],
      }),
      [
        { name: "Test", rerun: true, detail: null },
        {
          name: "No native",
          rerun: false,
          detail: "Tangled did not name the pipeline workflow for this check.",
        },
      ],
    );
    for (const expected of [
      "pr merge 11 -R alice.example/repo --squash",
      "pr edit 11 -R alice.example/repo --title New title --body New body",
      "pr comment 11 -R alice.example/repo --body Hello",
      "comment edit at://x/comment/1 -R alice.example/repo --body Edited",
      "pipeline retry pipeline-1 -w test -R alice.example/repo",
    ]) {
      assert.ok(
        tg.calls.some((args) => args.join(" ") === expected),
        expected,
      );
    }
  }).pipe(Effect.provide(Cli.layer.pipe(Layer.provideMerge(tg.layer))));
});

it.effect("reports only the current head's checks and keeps the latest workflow run", () => {
  const uri = "at://did:plc:repo/org.tangled.track.ticket/11";
  const head = "head-sha";
  const pull = {
    rkey: "11",
    uri,
    title: "Current head checks",
    state: "open",
    author: { did: "did:plc:alice", handle: "alice.example" },
    createdAt: "2026-10-14T09:00:00Z",
    updatedAt: "2026-10-14T11:00:00Z",
    commentCount: 0,
    sourceBranch: "feature",
    targetBranch: "main",
    head,
    labels: [],
    assignees: [],
  };
  const pipelines = [
    {
      id: "stale",
      commit: "old-sha",
      createdAt: "2026-10-13T10:00:00Z",
      trigger: { pull: uri, action: "opened" },
      workflows: [
        { id: "lint", name: "Lint", status: "failed" },
        { id: "test", name: "Test", status: "cancelled" },
      ],
    },
    {
      id: "head-1",
      commit: head,
      createdAt: "2026-10-14T10:00:00Z",
      trigger: { pull: uri, action: "synchronize" },
      workflows: [
        { id: "lint", name: "Lint", status: "success" },
        { id: "test", name: "Test", status: "failure" },
      ],
    },
    {
      id: "head-2",
      commit: head,
      createdAt: "2026-10-14T11:00:00Z",
      trigger: { pull: uri, action: "synchronize" },
      workflows: [{ id: "test", name: "Test", status: "success" }],
    },
  ];
  const view = { ...pull, body: "", comments: [], pipelines };
  const tg = fakeTg({
    "pr list alice.example/repo --limit 1000 --json": {
      stdout: JSON.stringify({ items: [pull], total: 1 }),
    },
    "pipeline list alice.example/repo --limit 100 --json": {
      stdout: JSON.stringify(pipelines),
    },
    "pr view 11 -R alice.example/repo --comments --checks --json": {
      stdout: JSON.stringify(view),
    },
    "pr view 11 -R alice.example/repo --json": { stdout: JSON.stringify(view) },
    "pr diff 11 -R alice.example/repo --no-pager --color=never": { stdout: "" },
    "pr checks 11 -R alice.example/repo --json": { stdout: JSON.stringify(pipelines) },
  });
  return Effect.gen(function* () {
    const provider = yield* Provider.make;
    const reference = {
      cwd: "/repo",
      host: "tangled.org",
      repository: "alice.example/repo",
      number: 11,
    };
    const detail = yield* provider.getChangeRequest(reference);
    assert.strictEqual(detail.checksState, "passing");
    assert.deepStrictEqual(
      detail.checks.map((check) => [check.name, check.status, check.nativeId]),
      [
        ["Test", "success", "head-2/test"],
        ["Lint", "success", "head-1/lint"],
      ],
    );
    const readChecks = provider.getChangeRequestChecks;
    assert(readChecks !== undefined);
    const checks = yield* readChecks(reference);
    assert.strictEqual(checks.state, "open");
    assert.deepStrictEqual(
      checks.checks.map((check) => [check.name, check.status]),
      [
        ["Test", "success"],
        ["Lint", "success"],
      ],
    );
    const list = yield* provider.listChangeRequests({
      ...reference,
      state: "all",
      involvement: "all",
      viewer: "alice.example",
      limit: 10,
    });
    assert.strictEqual(list.items[0]?.checksState, "passing");
  }).pipe(Effect.provide(Cli.layer.pipe(Layer.provideMerge(tg.layer))));
});
