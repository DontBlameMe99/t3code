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
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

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
  bodyFromView,
  pullFromItem,
  pullFromView,
  pullNumber,
  TangledItemListSchema,
  TangledPipelineListSchema,
  stripBinaryPatches,
  TangledViewSchema,
  type TangledAuthor,
  type TangledPipeline,
  type TangledPull,
  type TangledView,
} from "./tangledPulls.ts";

const KIND = SourceControlProviderKind.make("tangled");
// `tg pr diff` embeds binary patches, so allow enough to read and strip a large binary file.
const DIFF_MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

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

function actorOfAuthor(author: TangledAuthor): PullRequestActor {
  return { login: author.handle ?? author.did, name: null, avatarUrl: null };
}

function commentsOfView(
  view: TangledView,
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
    const author = actorOfAuthor(comment.author);
    const body = comment.body;
    const url = `https://tangled.org/${repository}/pulls/${number}#comment-${comment.rkey}`;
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
    readonly state: "all" | "open" | "closed" | "merged";
  }) {
    const args = ["pr", "list", input.repository, "--limit", "1000"];
    if (input.state !== "all") args.push("--state", input.state);
    const page = yield* cli
      .runJson({
        cwd: input.cwd,
        args,
        schema: TangledItemListSchema,
      })
      .pipe(Effect.mapError((cause) => cliFailure(input.operation, cause)));
    return { pulls: page.items.map(pullFromItem), total: page.total ?? null };
  });

  const readView = Effect.fn("TangledPullRequestProvider.readView")(function* (input: {
    readonly operation: string;
    readonly cwd: string;
    readonly rkey: string;
    readonly repository: string;
    readonly comments: boolean;
    readonly checks: boolean;
  }) {
    const args = ["pr", "view", input.rkey, "-R", input.repository];
    if (input.comments) args.push("--comments");
    if (input.checks) args.push("--checks");
    const view = yield* cli
      .runJson({
        cwd: input.cwd,
        args,
        schema: TangledViewSchema,
      })
      .pipe(Effect.mapError((cause) => cliFailure(input.operation, cause)));
    return { view, pull: pullFromView(view) };
  });

  const readDiff = Effect.fn("TangledPullRequestProvider.readDiff")(function* (input: {
    readonly operation: string;
    readonly cwd: string;
    readonly repository: string;
    readonly rkey: string;
  }) {
    const result = yield* cli
      .runText({
        cwd: input.cwd,
        args: ["pr", "diff", input.rkey, "-R", input.repository, "--no-pager", "--color=never"],
        maxOutputBytes: DIFF_MAX_OUTPUT_BYTES,
      })
      .pipe(Effect.mapError((cause) => cliFailure(input.operation, cause)));
    return { patch: stripBinaryPatches(result.stdout), truncated: result.truncated };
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

  const toChangeRequest = (
    pull: TangledPull,
    number: number,
    repository: string,
  ): ProviderChangeRequest => ({
    number,
    title: pull.title,
    url: `https://tangled.org/${repository}/pulls/${number}`,
    author: pull.author ? { login: pull.author.handle, name: null, avatarUrl: null } : null,
    headBranch: pull.sourceBranch ?? "",
    baseBranch: pull.targetBranch ?? "",
    state: pullState(pull.state),
    isDraft: false,
    mergeability: "unknown",
    additions: 0,
    deletions: 0,
    createdAt: pull.createdAt,
    updatedAt: pull.updatedAt ?? pull.createdAt,
    reviewRequestLogins: [],
    labels: (pull.labels ?? []).map((label) => ({
      name: label.name,
      color: label.color ?? null,
    })),
  });

  const resolveChangeRequest = Effect.fn("TangledPullRequestProvider.resolveChangeRequest")(
    function* (input: {
      readonly operation: string;
      readonly pull: TangledPull;
      readonly number: number;
      readonly repository: string;
    }) {
      const changeRequest = toChangeRequest(input.pull, input.number, input.repository);
      return {
        ...changeRequest,
        mergedAt: yield* terminalAt(changeRequest, "merged"),
        closedAt: yield* terminalAt(changeRequest, "closed"),
      };
    },
  );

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
        args: ["pipeline", "list", input.repository, "--limit", "100"],
        schema: TangledPipelineListSchema,
      })
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<TangledPipeline>));

  const checksFromPipelines = (
    pipelines: ReadonlyArray<TangledPipeline>,
    head: string | undefined,
    repository: string,
  ): ReadonlyArray<ProviderCheck> => {
    const matching =
      head === undefined ? pipelines : pipelines.filter((pipeline) => pipeline.commit === head);
    const ordered = matching
      .map((pipeline, index) => ({ pipeline, index }))
      .sort((a, b) => {
        const byTime = (b.pipeline.createdAt ?? "").localeCompare(a.pipeline.createdAt ?? "");
        return byTime !== 0 ? byTime : a.index - b.index;
      });
    const seen = new Set<string>();
    const checks: Array<ProviderCheck> = [];
    for (const { pipeline } of ordered) {
      for (const workflow of pipeline.workflows) {
        if (seen.has(workflow.id)) continue;
        seen.add(workflow.id);
        checks.push({
          name: workflow.name.trim() || workflow.id,
          status: checkStatusOf(workflow.status),
          description: workflow.error ?? null,
          url: `https://tangled.org/${repository}/pipelines/${pipeline.id}/workflow/${workflow.id}`,
          nativeId: `${pipeline.id}/${workflow.id}`,
        });
      }
    }
    return checks;
  };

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
          Effect.flatMap((status) => {
            const login = activeTangledLogin(status);
            const account = login?.handle ?? login?.did;
            return account !== undefined
              ? Effect.succeed(account)
              : Effect.fail(
                  failure(
                    "getViewer",
                    "Run `tg auth login <handle>` to sign in to Tangled.",
                    "unauthenticated",
                  ),
                );
          }),
        ),

    listChangeRequests: (input) =>
      listed({
        operation: "listChangeRequests",
        cwd: input.cwd,
        repository: input.repository,
        state: input.state,
      }).pipe(
        Effect.flatMap(({ pulls, total }) =>
          Effect.gen(function* () {
            const items: Array<{ readonly pull: TangledPull; readonly number: number }> = [];
            for (const pull of pulls) {
              const number = pullNumber(pull.rkey);
              if (number === null) {
                return yield* failure(
                  "listChangeRequests",
                  `Tangled returned pull request key "${pull.rkey}", which is not a number.`,
                );
              }
              items.push({ pull, number });
            }
            const numberedItems = items.sort((a, b) => a.number - b.number);
            const matches = numberedItems.filter(({ pull }) => {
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
              ? matches.filter(({ pull }) =>
                  pull.title.toLowerCase().includes(input.query!.toLowerCase()),
                )
              : matches;
            const selected = searched.toSorted((a, b) => b.number - a.number).slice(0, input.limit);
            const [page, pipelines] = yield* Effect.all(
              [
                Effect.forEach(
                  selected,
                  (item) =>
                    resolveChangeRequest({
                      operation: "listChangeRequests",
                      pull: item.pull,
                      number: item.number,
                      repository: input.repository,
                    }),
                  { concurrency: 4 },
                ),
                pipelinesOf({ cwd: input.cwd, repository: input.repository }),
              ],
              { concurrency: 2 },
            );
            const pullByUri = new Map<string, TangledPull>();
            for (const { pull } of selected) {
              if (pull.uri !== undefined) pullByUri.set(pull.uri, pull);
            }
            const pipelinesByUri = new Map<string, Array<TangledPipeline>>();
            for (const pipeline of pipelines) {
              const uri = pipeline.trigger?.pull;
              if (uri === undefined || uri === null) continue;
              const pull = pullByUri.get(uri);
              if (pull === undefined) continue;
              if (pull.head !== undefined && pipeline.commit !== pull.head) continue;
              const grouped = pipelinesByUri.get(uri);
              if (grouped === undefined) pipelinesByUri.set(uri, [pipeline]);
              else grouped.push(pipeline);
            }
            return {
              items: page.map((item, index) => {
                const pull = selected[index]?.pull;
                const checks =
                  pull?.uri === undefined
                    ? []
                    : checksFromPipelines(
                        pipelinesByUri.get(pull.uri) ?? [],
                        pull.head,
                        input.repository,
                      );
                const checksState = checksStateOf(checks);
                return checksState === undefined ? item : { ...item, checksState };
              }),
              truncated:
                searched.length > page.length ||
                (total !== null && total > pulls.length && selected.length === input.limit),
              continues: false,
            } satisfies ProviderChangeRequestPage;
          }),
        ),
      ),

    getChangeRequest: (input) =>
      readView({
        operation: "getChangeRequest",
        cwd: input.cwd,
        rkey: String(input.number),
        repository: input.repository,
        comments: true,
        checks: true,
      }).pipe(
        Effect.flatMap(({ view, pull }) =>
          Effect.gen(function* () {
            const [diff, mergedAt, closedAt] = yield* Effect.all(
              [
                readDiff({
                  operation: "getChangeRequest",
                  cwd: input.cwd,
                  repository: input.repository,
                  rkey: String(input.number),
                }),
                terminalAt(toChangeRequest(pull, input.number, input.repository), "merged"),
                terminalAt(toChangeRequest(pull, input.number, input.repository), "closed"),
              ],
              { concurrency: 3 },
            );
            const stats = diffStats(diff.patch);
            const checks = checksFromPipelines(view.pipelines ?? [], pull.head, input.repository);
            const checksState = checksStateOf(checks);
            return {
              ...toChangeRequest(pull, input.number, input.repository),
              body: bodyFromView(view),
              changedFiles: stats.changedFiles,
              additions: stats.additions,
              deletions: stats.deletions,
              headSha: pull.head ?? null,
              mergedAt,
              closedAt,
              reviewers: [],
              checks,
              ...(checksState === undefined ? {} : { checksState }),
              mergeCapabilities: { merge: true, squash: true, rebase: true },
              viewerPermissions: permissions(),
            } satisfies ProviderChangeRequestDetail;
          }),
        ),
      ),

    getChangeRequestChecks: Effect.fn("TangledPullRequestProvider.getChangeRequestChecks")(
      function* (input) {
        const rkey = String(input.number);
        const view = yield* readView({
          operation: "getChangeRequestChecks",
          cwd: input.cwd,
          rkey,
          repository: input.repository,
          comments: false,
          checks: false,
        });
        const pipelines = yield* cli
          .runJson({
            cwd: input.cwd,
            args: ["pr", "checks", rkey, "-R", input.repository],
            schema: TangledPipelineListSchema,
          })
          .pipe(Effect.mapError((cause) => cliFailure("getChangeRequestChecks", cause)));
        return {
          state: pullState(view.pull.state),
          checks: checksFromPipelines(pipelines, view.pull.head, input.repository),
        };
      },
    ),

    getChangeRequestSummary: (input) =>
      readView({
        operation: "getChangeRequestSummary",
        cwd: input.cwd,
        rkey: String(input.number),
        repository: input.repository,
        comments: false,
        checks: false,
      }).pipe(
        Effect.flatMap(({ pull }) =>
          resolveChangeRequest({
            operation: "getChangeRequestSummary",
            pull,
            number: input.number,
            repository: input.repository,
          }),
        ),
        Effect.flatMap(summaryOf),
      ),

    getChangeRequestActivity: (input) =>
      readView({
        operation: "getChangeRequestActivity",
        cwd: input.cwd,
        rkey: String(input.number),
        repository: input.repository,
        comments: true,
        checks: false,
      }).pipe(
        Effect.map(({ pull, view }) => {
          const { comments, overviewThreads } = commentsOfView(
            view,
            input.repository,
            input.number,
          );
          return {
            author: pull.author ? { login: pull.author.handle, name: null, avatarUrl: null } : null,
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

    getViewerPermissions: () => Effect.succeed(permissions()),
    getDiff: (input) =>
      readView({
        operation: "getDiff",
        cwd: input.cwd,
        rkey: String(input.number),
        repository: input.repository,
        comments: false,
        checks: false,
      }).pipe(
        Effect.flatMap(() =>
          readDiff({
            operation: "getDiff",
            cwd: input.cwd,
            repository: input.repository,
            rkey: String(input.number),
          }),
        ),
        Effect.map(({ patch, truncated }) => ({
          patch,
          truncated,
          nextCursor: null,
        })),
      ),

    runAction: Effect.fn("TangledPullRequestProvider.runAction")(function* (input) {
      const rkey = String(input.number);
      if (input.expectedHeadSha !== undefined) {
        const current = yield* readView({
          operation: "runAction",
          cwd: input.cwd,
          rkey,
          repository: input.repository,
          comments: false,
          checks: false,
        });
        if (current.view.head !== input.expectedHeadSha) {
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
          "pr",
          "merge",
          rkey,
          "-R",
          input.repository,
          method === "squash" ? "--squash" : method === "rebase" ? "--rebase" : "--merge",
        ];
      } else if (input.action === "close" || input.action === "reopen") {
        args = ["pr", input.action, rkey, "-R", input.repository];
      } else {
        return yield* failure("runAction", `The \`tg\` CLI cannot ${input.action} a pull request.`);
      }
      yield* cli
        .run({ cwd: input.cwd, args })
        .pipe(Effect.mapError((cause) => cliFailure("runAction", cause)));
      const after = yield* readView({
        operation: "runAction",
        cwd: input.cwd,
        rkey,
        repository: input.repository,
        comments: false,
        checks: false,
      });
      return yield* summaryOf(toChangeRequest(after.pull, input.number, input.repository));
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
            args: ["pipeline", "retry", pipelineId, "-w", workflowId, "-R", input.repository],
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
        const args = ["pr", "edit", String(input.number), "-R", input.repository];
        if (input.title !== undefined) args.push("--title", input.title);
        if (input.body !== undefined) args.push("--body", input.body);
        yield* cli
          .run({ cwd: input.cwd, args })
          .pipe(Effect.mapError((cause) => cliFailure("updateChangeRequest", cause)));
      },
    ),

    comment: Effect.fn("TangledPullRequestProvider.comment")(function* (input) {
      yield* cli
        .run({
          cwd: input.cwd,
          args: [
            "pr",
            "comment",
            String(input.number),
            "-R",
            input.repository,
            "--body",
            input.body,
          ],
        })
        .pipe(Effect.mapError((cause) => cliFailure("comment", cause)));
    }),

    updateComment: (input) =>
      cli
        .run({
          cwd: input.cwd,
          args: ["comment", "edit", input.commentId, "-R", input.repository, "--body", input.body],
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
