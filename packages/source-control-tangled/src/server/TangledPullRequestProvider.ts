import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import type {
  PullRequestAction,
  PullRequestActor,
  PullRequestCapabilities,
  PullRequestComment,
  PullRequestMergeMethod,
  PullRequestOverviewThread,
  PullRequestCheckStatus,
  PullRequestChecksState,
  PullRequestState,
  PullRequestViewerPermissions,
} from "@t3tools/contracts/pullRequest";
import * as Cache from "effect/Cache";
import * as Duration from "effect/Duration";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";

import {
  PullRequestProviderError,
  type ProviderChangeRequest,
  type ProviderChangeRequestDetail,
  type ProviderChangeRequestPage,
  type ProviderChangeRequestSummary,
  type ProviderCheck,
  type PullRequestProviderApi,
} from "@t3tools/source-control-core/server/PullRequestProvider";

import {
  activeTangledLogin,
  TangledAuthStatusSchema,
  TangledCli,
  type TangledCliError,
} from "./TangledCli.ts";
import {
  bodyFromTicket,
  isTangledRepositoryDid,
  numberPulls,
  offsetFromRows,
  parsePullPageRows,
  parseSourceBranch,
  pullFromTicket,
  type NumberedPull,
  type ParsedSourceBranch,
  TangledPipelineListSchema,
  TangledPullListSchema,
  TangledPullViewSchema,
  type TangledPipeline,
} from "./tangledPulls.ts";

const KIND = SourceControlProviderKind.make("tangled");

const ACTIONS = ["merge", "close", "reopen"] as const satisfies ReadonlyArray<PullRequestAction>;
const MERGE_METHODS = [
  "merge",
  "squash",
  "rebase",
] as const satisfies ReadonlyArray<PullRequestMergeMethod>;

const CAPABILITIES: PullRequestCapabilities = {
  diff: true,
  comment: true,
  actions: [...ACTIONS],
  mergeMethods: [...MERGE_METHODS],
  search: true,
  stacks: false,
  reactions: false,
  labels: false,
  review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
  reviewers: { request: false, listCandidates: false },
  edit: { changeRequest: true, comment: true },
};

const permissions = (): PullRequestViewerPermissions => ({
  actions: [...ACTIONS],
  comment: true,
  resolve: false,
  verdicts: [],
  requestReviewers: false,
  editChangeRequest: true,
});

const OFFSET_TTL = Duration.minutes(30);
const OFFSET_CACHE_CAPACITY = 32;

const SOURCE_BRANCH_TTL = Duration.minutes(10);
const SOURCE_BRANCH_CACHE_CAPACITY = 512;
const SOURCE_BRANCH_CONCURRENCY = 4;

const pullState = (state: string): PullRequestState =>
  state === "merged" || state === "completed" ? "merged" : state === "closed" ? "closed" : "open";

function diffStats(patch: string): {
  readonly changedFiles: number;
  readonly additions: number;
  readonly deletions: number;
} {
  let changedFiles = 0;
  let additions = 0;
  let deletions = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) changedFiles += 1;
    else if (line.startsWith("+") && !line.startsWith("+++")) additions += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
  }
  return { changedFiles, additions, deletions };
}

function actorOfDid(did: string): PullRequestActor {
  return { login: did, name: null, avatarUrl: null };
}

function commentsOfView(
  view: {
    readonly comments?:
      | ReadonlyArray<{
          readonly uri: string;
          readonly body?: { readonly text: string } | null | undefined;
          readonly createdAt: string;
          readonly editor?: string | null | undefined;
        }>
      | undefined;
  },
  repository: string,
  number: number,
): {
  readonly comments: ReadonlyArray<PullRequestComment>;
  readonly overviewThreads: ReadonlyArray<PullRequestOverviewThread>;
} {
  const comments: Array<PullRequestComment> = [];
  const overviewThreads: Array<PullRequestOverviewThread> = [];
  const ordered = [...(view.comments ?? [])].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  for (const comment of ordered) {
    const rkey = comment.uri.split("/").at(-1) ?? comment.uri;
    const author = actorOfDid(comment.editor ?? "unknown");
    const body = comment.body?.text ?? "";
    const url = `https://tangled.org/${repository}/pulls/${number}#comment-${rkey}`;
    const item: PullRequestComment = {
      id: comment.uri,
      kind: "issue-comment",
      author,
      body,
      createdAt: comment.createdAt,
      editedAt: null,
      url,
      path: null,
      reviewState: null,
    };
    comments.push(item);
    overviewThreads.push({
      id: comment.uri,
      path: null,
      line: null,
      side: "right",
      isResolved: false,
      isOutdated: false,
      comments: [
        {
          id: comment.uri,
          author,
          body,
          createdAt: comment.createdAt,
          editedAt: null,
          url,
        },
      ],
      commentCount: 1,
      canResolve: false,
    });
  }
  return { comments, overviewThreads };
}

export const make = Effect.gen(function* () {
  const cli = yield* TangledCli;
  const httpClient = yield* HttpClient.HttpClient;

  const failure = (
    operation: string,
    detail: string,
    reason: PullRequestProviderError["reason"] = "failed",
  ) => new PullRequestProviderError({ provider: KIND, operation, reason, detail });

  const cliFailure = (operation: string, cause: TangledCliError) =>
    failure(
      operation,
      cause.detail,
      cause.reason === "authentication"
        ? "unauthenticated"
        : cause.reason === "missing-cli"
          ? "missing-tool"
          : "failed",
    );

  const unsupported = (operation: string, detail: string) => () =>
    Effect.fail(failure(operation, detail));

  const listed = Effect.fn("TangledPullRequestProvider.listed")(function* (input: {
    readonly operation: string;
    readonly cwd: string;
    readonly repository: string;
  }) {
    return yield* cli
      .runJson({
        cwd: input.cwd,
        args: ["pull", "list", "-R", input.repository, "--state", "all", "--limit", "1000"],
        schema: TangledPullListSchema,
      })
      .pipe(
        Effect.map((tickets) => numberPulls(tickets.map(pullFromTicket))),
        Effect.mapError((cause) => cliFailure(input.operation, cause)),
      );
  });

  const offsets = yield* Cache.make({
    lookup: Effect.fn("TangledPullRequestProvider.offset")(function* (repository: string) {
      const pulls = yield* listed({
        operation: "listChangeRequests",
        cwd: ".",
        repository,
      });
      if (pulls.length === 0) return 0;
      const html = yield* Effect.gen(function* () {
        const response = yield* httpClient.execute(
          HttpClientRequest.get(`https://tangled.org/${repository}/pulls?q=state%3Aall`).pipe(
            HttpClientRequest.setHeader("accept", "text/html"),
          ),
        );
        if (response.status < 200 || response.status >= 300) return null;
        return (yield* collectUint8StreamText({
          stream: response.stream,
          maxBytes: 4 * 1024 * 1024,
        })).text;
      }).pipe(Effect.orElseSucceed(() => null));
      return html === null ? null : offsetFromRows(parsePullPageRows(html, repository), pulls);
    }),
    capacity: OFFSET_CACHE_CAPACITY,
    timeToLive: OFFSET_TTL,
  });

  const sourceBranches = yield* Cache.make({
    lookup: Effect.fn("TangledPullRequestProvider.sourceBranch")(function* (key: string) {
      const separator = key.indexOf("\0");
      const second = key.indexOf("\0", separator + 1);
      const cwd = key.slice(0, separator);
      const repository = key.slice(separator + 1, second);
      const rkey = key.slice(second + 1);
      const value = yield* cli.runJson({
        cwd,
        args: ["pull", "view", rkey, "-R", repository, "--no-patch"],
        template: "json(source_branch)",
        schema: Schema.String,
      });
      return parseSourceBranch(value);
    }),
    capacity: SOURCE_BRANCH_CACHE_CAPACITY,
    timeToLive: SOURCE_BRANCH_TTL,
  });

  const sourceBranchOf = Effect.fn("TangledPullRequestProvider.sourceBranchOf")(function* (input: {
    readonly operation: string;
    readonly cwd: string;
    readonly repository: string;
    readonly rkey: string;
  }) {
    const key = `${input.cwd}\0${input.repository}\0${input.rkey}`;
    return yield* Cache.get(sourceBranches, key).pipe(
      Effect.mapError((cause) => cliFailure(input.operation, cause)),
    );
  });

  const toChangeRequest = (
    entry: NumberedPull,
    number: number,
    repository: string,
    source: ParsedSourceBranch,
  ): ProviderChangeRequest => {
    const pull = entry.pull;
    const forkRepository =
      source.repository !== undefined && !isTangledRepositoryDid(source.repository)
        ? source.repository
        : undefined;
    return {
      number,
      title: pull.title,
      url: `https://tangled.org/${repository}/pulls/${number}`,
      author:
        pull.author === undefined
          ? null
          : { login: pull.author.handle, name: null, avatarUrl: null },
      headBranch: source.branch,
      ...(forkRepository !== undefined && forkRepository !== repository
        ? { headRepositoryNameWithOwner: forkRepository }
        : {}),
      baseBranch: pull.targetBranch ?? "",
      state: pullState(pull.state),
      isDraft: false,
      mergeability: "unknown",
      additions: 0,
      deletions: 0,
      createdAt: pull.createdAt,
      updatedAt: pull.updatedAt ?? pull.createdAt,
      reviewRequestLogins: [],
      labels: (entry.pull.labels ?? []).map((label) => ({ name: label.key, color: null })),
    };
  };

  const resolveChangeRequest = Effect.fn("TangledPullRequestProvider.resolveChangeRequest")(
    function* (input: {
      readonly operation: string;
      readonly cwd: string;
      readonly repository: string;
      readonly entry: NumberedPull;
      readonly number: number;
    }) {
      const source = yield* sourceBranchOf({
        operation: input.operation,
        cwd: input.cwd,
        repository: input.repository,
        rkey: input.entry.pull.rkey,
      });
      const changeRequest = toChangeRequest(input.entry, input.number, input.repository, source);
      return {
        ...changeRequest,
        mergedAt: yield* terminalAt(changeRequest, "merged"),
        closedAt: yield* terminalAt(changeRequest, "closed"),
      };
    },
  );

  const numbered = Effect.fn("TangledPullRequestProvider.numbered")(function* (input: {
    readonly operation: string;
    readonly cwd: string;
    readonly repository: string;
  }) {
    const pulls = yield* listed(input);
    if (pulls.length === 0) return [];
    const tickets = pulls.map((entry) => ({
      entry,
      number: /^[1-9]\d*$/u.test(entry.pull.rkey) ? Number(entry.pull.rkey) : NaN,
    }));
    if (tickets.every(({ number }) => Number.isSafeInteger(number))) {
      return tickets.sort((a, b) => a.number - b.number);
    }
    const offset = yield* Cache.get(offsets, input.repository).pipe(
      Effect.tapError(() => Cache.invalidate(offsets, input.repository)),
    );
    if (offset === null) {
      yield* Cache.invalidate(offsets, input.repository);
      return yield* failure(
        input.operation,
        `Tangled did not report how ${input.repository} numbers its pull requests, so they cannot be listed by number. Open the repository on tangled.org once, or read them with \`tangled pull list\`.`,
      );
    }
    return pulls.map((entry) => ({ entry, number: entry.index + offset }));
  });

  const byNumber = Effect.fn("TangledPullRequestProvider.byNumber")(function* (input: {
    readonly operation: string;
    readonly cwd: string;
    readonly number: number;
    readonly repository: string;
  }) {
    const items = yield* numbered(input);
    const found = items.find((item) => item.number === input.number);
    if (found === undefined) {
      return yield* failure(
        input.operation,
        `Pull request #${input.number} was not found in ${input.repository}.`,
        "not-found",
      );
    }
    return found;
  });

  const readView = Effect.fn("TangledPullRequestProvider.readView")(function* (input: {
    readonly operation: string;
    readonly cwd: string;
    readonly number: number;
    readonly repository: string;
    readonly full: boolean;
    readonly comments: boolean;
  }) {
    const found = yield* byNumber({
      operation: input.operation,
      cwd: input.cwd,
      number: input.number,
      repository: input.repository,
    });
    const args = ["pull", "view", found.entry.pull.rkey, "-R", input.repository];
    if (!input.full) args.push("--no-patch");
    if (input.comments) args.push("--comments");
    const detail = yield* cli
      .runJson({
        cwd: input.cwd,
        args,
        schema: TangledPullViewSchema,
      })
      .pipe(Effect.mapError((cause) => cliFailure(input.operation, cause)));
    const viewed = pullFromTicket(detail);
    const entry: NumberedPull = {
      ...found.entry,
      pull: { ...found.entry.pull, ...viewed },
    };
    const pull = yield* resolveChangeRequest({
      operation: input.operation,
      cwd: input.cwd,
      repository: input.repository,
      entry,
      number: found.number,
    });
    return { found, detail, entry, pull };
  });

  const terminalSeen = new Map<string, string>();
  const terminalAt = Effect.fn("TangledPullRequestProvider.terminalAt")(function* (
    pull: ProviderChangeRequest,
    state: "merged" | "closed",
  ) {
    if (pull.state !== state) {
      return state === "merged" ? (pull.mergedAt ?? null) : (pull.closedAt ?? null);
    }
    const key = `${pull.url}|${state}`;
    const seen = terminalSeen.get(key);
    if (seen !== undefined) return seen;
    const now = DateTime.formatIso(yield* DateTime.now);
    terminalSeen.set(key, now);
    return now;
  });

  const summaryOf = Effect.fn("TangledPullRequestProvider.summaryOf")(function* (
    pull: ProviderChangeRequest,
  ) {
    const closedAt = yield* terminalAt(pull, "closed");
    const mergedAt = yield* terminalAt(pull, "merged");
    return {
      number: pull.number,
      title: pull.title,
      url: pull.url,
      headBranch: pull.headBranch,
      baseBranch: pull.baseBranch,
      state: pull.state,
      closedAt,
      mergedAt,
      updatedAt: pull.updatedAt,
      author: pull.author,
    } satisfies ProviderChangeRequestSummary;
  });

  const checkStatusOf = (status: string): PullRequestCheckStatus => {
    switch (status.toLowerCase()) {
      case "success":
      case "passed":
        return "success";
      case "failure":
      case "failed":
      case "error":
      case "timeout":
        return "failure";
      case "cancelled":
      case "canceled":
        return "cancelled";
      case "skipped":
        return "skipped";
      case "neutral":
        return "neutral";
      case "action-required":
      case "waiting-approval":
      case "awaiting-approval":
        return "action-required";
      default:
        return "pending";
    }
  };

  const checksStateOf = (
    checks: ReadonlyArray<ProviderCheck>,
  ): PullRequestChecksState | undefined => {
    if (checks.length === 0) return undefined;
    if (checks.some((check) => check.status === "failure" || check.status === "cancelled")) {
      return "failing";
    }
    if (checks.some((check) => check.status === "pending" || check.status === "action-required")) {
      return "pending";
    }
    return "passing";
  };

  const pipelinesOf = (input: { readonly cwd: string; readonly repository: string }) =>
    cli
      .runJson({
        cwd: input.cwd,
        args: ["pipeline", "list", "-R", input.repository, "-L", "100"],
        schema: TangledPipelineListSchema,
      })
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<TangledPipeline>));

  const checksFromPipeline = (
    pipeline: TangledPipeline,
    repository: string,
  ): ReadonlyArray<ProviderCheck> =>
    pipeline.workflows.map((workflow) => ({
      name: workflow.name.trim() || workflow.id,
      status: checkStatusOf(workflow.status),
      description: workflow.error ?? null,
      url: `https://tangled.org/${repository}/pipelines/${pipeline.id}/workflow/${workflow.id}`,
      nativeId: `${pipeline.id}/${workflow.id}`,
    }));

  const checksOf = Effect.fn("TangledPullRequestProvider.checksOf")(function* (input: {
    readonly cwd: string;
    readonly repository: string;
    readonly pullUri: string | undefined;
    readonly state: PullRequestState;
  }) {
    if (input.pullUri === undefined) {
      return { state: input.state, checks: [] as ReadonlyArray<ProviderCheck> };
    }
    const pipelines = yield* pipelinesOf({ cwd: input.cwd, repository: input.repository });
    const pipeline = pipelines.find((candidate) => candidate.trigger.pull === input.pullUri);
    if (pipeline === undefined) {
      return { state: input.state, checks: [] as ReadonlyArray<ProviderCheck> };
    }
    return { state: input.state, checks: checksFromPipeline(pipeline, input.repository) };
  });

  const provider: PullRequestProviderApi = {
    kind: KIND,
    capabilities: CAPABILITIES,

    getViewer: (input) =>
      cli
        .runJson({
          cwd: input.cwd,
          args: ["auth", "status"],
          schema: TangledAuthStatusSchema,
        })
        .pipe(
          Effect.mapError((cause) => cliFailure("getViewer", cause)),
          Effect.flatMap((logins) => {
            const login = activeTangledLogin(logins);
            return login !== undefined && login.valid && login.status !== "expired"
              ? Effect.succeed(login.handle ?? login.did)
              : Effect.fail(
                  failure(
                    "getViewer",
                    "Run `tangled auth login <handle>` to sign the Tangled CLI in.",
                    "unauthenticated",
                  ),
                );
          }),
        ),

    listChangeRequests: (input) =>
      numbered({
        operation: "listChangeRequests",
        cwd: input.cwd,
        repository: input.repository,
      }).pipe(
        Effect.flatMap((items) => {
          const matches = items.filter(({ entry }) => {
            const pull = entry.pull;
            const state = pullState(pull.state);
            if (input.state !== "all" && state !== input.state) return false;
            const authored =
              pull.author !== undefined &&
              (pull.author.handle === input.viewer || pull.author.did === input.viewer);
            if (input.involvement === "authored") return authored;
            if (input.involvement === "reviewing") return false;
            return true;
          });
          const searched = input.query
            ? matches.filter(({ entry }) =>
                entry.pull.title.toLowerCase().includes(input.query!.toLowerCase()),
              )
            : matches;
          const selected = searched.toSorted((a, b) => b.number - a.number).slice(0, input.limit);
          return Effect.all(
            [
              Effect.forEach(
                selected,
                (item) =>
                  resolveChangeRequest({
                    operation: "listChangeRequests",
                    cwd: input.cwd,
                    repository: input.repository,
                    ...item,
                  }),
                { concurrency: SOURCE_BRANCH_CONCURRENCY },
              ),
              pipelinesOf({ cwd: input.cwd, repository: input.repository }),
            ],
            { concurrency: 2 },
          ).pipe(
            Effect.map(([page, pipelines]): ProviderChangeRequestPage => {
              const checksByUri = new Map<string, PullRequestChecksState>();
              for (const pipeline of pipelines) {
                const uri = pipeline.trigger.pull;
                if (uri === undefined || uri === null || checksByUri.has(uri)) continue;
                const state = checksStateOf(checksFromPipeline(pipeline, input.repository));
                if (state !== undefined) checksByUri.set(uri, state);
              }
              return {
                items: page.map((item, index) => {
                  const uri = selected[index]?.entry.pull.uri;
                  const checksState = uri === undefined ? undefined : checksByUri.get(uri);
                  return checksState === undefined ? item : { ...item, checksState };
                }),
                truncated: searched.length > page.length,
                continues: false,
              };
            }),
          );
        }),
      ),

    getChangeRequest: (input) =>
      readView({
        operation: "getChangeRequest",
        cwd: input.cwd,
        number: input.number,
        repository: input.repository,
        full: true,
        comments: true,
      }).pipe(
        Effect.flatMap(({ pull, detail }) =>
          checksOf({
            cwd: input.cwd,
            repository: input.repository,
            pullUri: detail.uri,
            state: pull.state,
          }).pipe(
            Effect.flatMap(({ checks }) =>
              Effect.all({
                mergedAt: terminalAt(pull, "merged"),
                closedAt: terminalAt(pull, "closed"),
              }).pipe(
                Effect.map(({ mergedAt, closedAt }): ProviderChangeRequestDetail => {
                  const stats = diffStats(detail.diff?.text ?? "");
                  const checksState = checksStateOf(checks);
                  return {
                    ...pull,
                    body: bodyFromTicket(detail),
                    changedFiles: stats.changedFiles,
                    additions: stats.additions,
                    deletions: stats.deletions,
                    headSha: detail.diff?.head ?? null,
                    mergedAt,
                    closedAt,
                    reviewers: [],
                    checks,
                    ...(checksState === undefined ? {} : { checksState }),
                    mergeCapabilities: { merge: true, squash: true, rebase: true },
                    viewerPermissions: permissions(),
                  };
                }),
              ),
            ),
          ),
        ),
      ),

    getChangeRequestChecks: Effect.fn("TangledPullRequestProvider.getChangeRequestChecks")(
      function* (input) {
        const found = yield* byNumber({
          operation: "getChangeRequestChecks",
          cwd: input.cwd,
          number: input.number,
          repository: input.repository,
        });
        const state = pullState(found.entry.pull.state);
        const { checks } = yield* checksOf({
          cwd: input.cwd,
          repository: input.repository,
          pullUri: found.entry.pull.uri,
          state,
        });
        return { state, checks };
      },
    ),

    getChangeRequestSummary: (input) =>
      byNumber({
        operation: "getChangeRequestSummary",
        cwd: input.cwd,
        number: input.number,
        repository: input.repository,
      }).pipe(
        Effect.flatMap((found) =>
          resolveChangeRequest({
            operation: "getChangeRequestSummary",
            cwd: input.cwd,
            repository: input.repository,
            ...found,
          }),
        ),
        Effect.flatMap(summaryOf),
      ),

    getChangeRequestActivity: (input) =>
      readView({
        operation: "getChangeRequestActivity",
        cwd: input.cwd,
        number: input.number,
        repository: input.repository,
        full: false,
        comments: true,
      }).pipe(
        Effect.map(({ pull, detail }) => {
          const { comments, overviewThreads } = commentsOfView(
            detail,
            input.repository,
            input.number,
          );
          return {
            author: pull.author,
            reviewers: [],
            comments,
            commentCount: comments.length,
            commentsTruncated: false,
            reviewThreads: [],
            overviewThreads,
            commits: [],
          };
        }),
      ),

    getViewerPermissions: (input) =>
      byNumber({
        operation: "getViewerPermissions",
        cwd: input.cwd,
        number: input.number,
        repository: input.repository,
      }).pipe(Effect.as(permissions())),

    getDiff: (input) =>
      readView({
        operation: "getDiff",
        cwd: input.cwd,
        number: input.number,
        repository: input.repository,
        full: true,
        comments: false,
      }).pipe(
        Effect.map(({ detail }) => ({
          patch: detail.diff?.text ?? "",
          truncated: false,
          nextCursor: null,
        })),
      ),

    runAction: Effect.fn("TangledPullRequestProvider.runAction")(function* (input) {
      const found = yield* byNumber({
        operation: "runAction",
        cwd: input.cwd,
        number: input.number,
        repository: input.repository,
      });
      const rkey = found.entry.pull.rkey;
      if (input.expectedHeadSha !== undefined) {
        const current = yield* readView({
          operation: "runAction",
          cwd: input.cwd,
          number: input.number,
          repository: input.repository,
          full: true,
          comments: false,
        });
        if (current.detail.diff?.head !== input.expectedHeadSha) {
          return yield* failure(
            "runAction",
            "The pull request head changed. Refresh it before merging again.",
          );
        }
      }
      let args: Array<string>;
      if (input.action === "merge") {
        const method = input.mergeMethod ?? "merge";
        args = [
          "pull",
          "merge",
          rkey,
          "-R",
          input.repository,
          method === "squash" ? "--squash" : method === "rebase" ? "--rebase" : "--merge",
        ];
      } else if (input.action === "close" || input.action === "reopen") {
        args = ["pull", input.action, rkey, "-R", input.repository];
      } else {
        return yield* failure(
          "runAction",
          `The Tangled CLI cannot ${input.action} a pull request.`,
        );
      }
      yield* cli
        .run({ cwd: input.cwd, args })
        .pipe(Effect.mapError((cause) => cliFailure("runAction", cause)));
      const after = yield* readView({
        operation: "runAction",
        cwd: input.cwd,
        number: input.number,
        repository: input.repository,
        full: false,
        comments: false,
      });
      return yield* summaryOf(after.pull);
    }),

    rerunChecks: Effect.fn("TangledPullRequestProvider.rerunChecks")(function* (input) {
      return yield* Effect.forEach(input.checks, (check) => {
        const [pipelineId, workflowId] = (check.nativeId ?? "").split("/");
        if (!pipelineId || !workflowId) {
          return Effect.succeed({
            name: check.name,
            rerun: false,
            detail: "Tangled did not name the pipeline workflow for this check.",
          });
        }
        return cli
          .run({
            cwd: input.cwd,
            args: ["pipeline", "retry", "-p", pipelineId, "-w", workflowId, "-R", input.repository],
          })
          .pipe(
            Effect.map(() => ({ name: check.name, rerun: true, detail: null })),
            Effect.catch((cause) =>
              Effect.succeed({
                name: check.name,
                rerun: false,
                detail: cliFailure("rerunChecks", cause).detail,
              }),
            ),
          );
      });
    }),

    updateChangeRequest: Effect.fn("TangledPullRequestProvider.updateChangeRequest")(
      function* (input) {
        if (input.title === undefined && input.body === undefined) return;
        const found = yield* byNumber({
          operation: "updateChangeRequest",
          cwd: input.cwd,
          number: input.number,
          repository: input.repository,
        });
        const args = ["pull", "edit", found.entry.pull.rkey, "-R", input.repository];
        if (input.title !== undefined) args.push("--title", input.title);
        if (input.body !== undefined) args.push("--body", "-");
        yield* cli
          .run({
            cwd: input.cwd,
            args,
            ...(input.body === undefined ? {} : { stdin: input.body }),
          })
          .pipe(Effect.mapError((cause) => cliFailure("updateChangeRequest", cause)));
      },
    ),

    comment: Effect.fn("TangledPullRequestProvider.comment")(function* (input) {
      const found = yield* byNumber({
        operation: "comment",
        cwd: input.cwd,
        number: input.number,
        repository: input.repository,
      });
      yield* cli
        .run({
          cwd: input.cwd,
          args: ["comment", "create", found.entry.pull.rkey, "-R", input.repository, "--body", "-"],
          stdin: input.body,
        })
        .pipe(Effect.mapError((cause) => cliFailure("comment", cause)));
    }),

    updateComment: (input) =>
      cli
        .run({
          cwd: input.cwd,
          args: ["comment", "edit", input.commentId, "-R", input.repository, "--body", "-"],
          stdin: input.body,
        })
        .pipe(Effect.mapError((cause) => cliFailure("updateComment", cause))),

    submitReview: unsupported(
      "submitReview",
      "Tangled pull request reviews are not submitted by this build.",
    ),
    listReviewerCandidates: unsupported(
      "listReviewerCandidates",
      "Tangled reviewer requests are not supported.",
    ),
    setReviewerRequest: unsupported(
      "setReviewerRequest",
      "Tangled reviewer requests are not supported.",
    ),
    replyToThread: unsupported("replyToThread", "Tangled review threads are not supported."),
    setReaction: unsupported("setReaction", "Tangled reactions are not supported."),
    setThreadResolution: unsupported(
      "setThreadResolution",
      "Tangled review threads are not supported.",
    ),
  };

  return provider;
});
