import {
  SourceControlProviderKind,
  type PullRequestCapabilities,
  type PullRequestState,
} from "@t3tools/contracts";
import * as Cache from "effect/Cache";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest } from "effect/http";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";

import {
  PullRequestProviderError,
  type ProviderChangeRequest,
  type ProviderChangeRequestDetail,
  type ProviderChangeRequestPage,
  type ProviderChangeRequestSummary,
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
  TangledPullListSchema,
  TangledPullViewSchema,
} from "./tangledPulls.ts";

const KIND = SourceControlProviderKind.make("tangled");

/**
 * What this build offers once a Tangled pull request can be named. Reading the list, its detail,
 * its summary and who wrote it all work; nothing that writes does, so every capability that would
 * reach the host is off and the panels that would offer it stay hidden.
 */
const CAPABILITIES: PullRequestCapabilities = {
  diff: false,
  comment: false,
  actions: [],
  mergeMethods: [],
  // Every pull request is listed at once and narrowed here, so a text filter is honoured.
  search: true,
  stacks: false,
  reactions: false,
  labels: false,
  review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
  reviewers: { request: false, listCandidates: false },
  edit: { changeRequest: false, comment: false },
};

/** One reader of tangled.org's numbering, per repository, for as long as it is likely to hold. */
const OFFSET_TTL = Duration.minutes(30);
const OFFSET_CACHE_CAPACITY = 32;

/** `tangled pull list` omits the source branch, so each row's branch is read from its patch. */
const SOURCE_BRANCH_TTL = Duration.minutes(10);
const SOURCE_BRANCH_CACHE_CAPACITY = 512;
const SOURCE_BRANCH_CONCURRENCY = 4;

const pullState = (state: string): PullRequestState =>
  state === "merged" || state === "completed" ? "merged" : state === "closed" ? "closed" : "open";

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

  /** Every pull request the CLI reports, ordered and placed the way tangled.org numbered them. */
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

  /**
   * The offset tangled.org's numbering carries past the records the CLI returns. It is not
   * something `pull list` reports, so it is read once from the repository's own page and cached;
   * a repository whose page cannot be read, or whose rows imply different offsets, reads as
   * unknown and its pull requests are left unnumbered rather than numbered wrongly.
   */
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
      }).pipe(
        // A page that cannot be read leaves the numbering unknown, which reads as a repository
        // whose pull requests are not listed rather than as a failure to report.
        Effect.orElseSucceed(() => null),
      );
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
      labels: [],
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
      return toChangeRequest(input.entry, input.number, input.repository, source);
    },
  );

  /** Every pull request in a repository, numbered. Refuses rather than inventing a number. */
  const numbered = Effect.fn("TangledPullRequestProvider.numbered")(function* (input: {
    readonly operation: string;
    readonly cwd: string;
    readonly repository: string;
  }) {
    const pulls = yield* listed(input);
    if (pulls.length === 0) return [];
    // org.tangled.track.ticket keys are repository-local numbers, with gaps for issues.
    const tickets = pulls.map((entry) => ({
      entry,
      number: /^[1-9]\d*$/u.test(entry.pull.rkey) ? Number(entry.pull.rkey) : NaN,
    }));
    if (tickets.every(({ number }) => Number.isSafeInteger(number))) {
      return tickets.sort((a, b) => a.number - b.number);
    }
    const offset = yield* Cache.get(offsets, input.repository).pipe(
      // A failed lookup, such as an expired session, must not outlast the sign-in that fixes it.
      Effect.tapError(() => Cache.invalidate(offsets, input.repository)),
    );
    if (offset === null) {
      // A repository may gain enough rows to resolve its numbering on the next attempt.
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

  const readByNumber = Effect.fn("TangledPullRequestProvider.readByNumber")(function* (input: {
    readonly operation: string;
    readonly cwd: string;
    readonly number: number;
    readonly repository: string;
  }) {
    const found = yield* byNumber(input);
    const detail = yield* cli
      .runJson({
        cwd: input.cwd,
        args: [
          "pull",
          "view",
          found.entry.pull.rkey,
          "-R",
          input.repository,
          "--no-patch",
          "--comments",
        ],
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
    return {
      pull,
      body: bodyFromTicket(detail),
      commentCount: detail.comments?.length ?? 0,
    };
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
            // Tangled reports no review requests, so a reviewer's pull request is one it does not
            // name; `reviewing` therefore keeps every row rather than dropping all of them.
            return true;
          });
          const searched = input.query
            ? matches.filter(({ entry }) =>
                entry.pull.title.toLowerCase().includes(input.query!.toLowerCase()),
              )
            : matches;
          const selected = searched.toSorted((a, b) => b.number - a.number).slice(0, input.limit);
          return Effect.forEach(
            selected,
            (item) =>
              resolveChangeRequest({
                operation: "listChangeRequests",
                cwd: input.cwd,
                repository: input.repository,
                ...item,
              }),
            { concurrency: SOURCE_BRANCH_CONCURRENCY },
          ).pipe(
            Effect.map((page): ProviderChangeRequestPage => ({
              items: page,
              truncated: searched.length > page.length,
              continues: false,
            })),
          );
        }),
      ),

    getChangeRequest: (input) =>
      readByNumber({
        operation: "getChangeRequest",
        cwd: input.cwd,
        number: input.number,
        repository: input.repository,
      }).pipe(
        Effect.map(({ pull, body }): ProviderChangeRequestDetail => ({
          ...pull,
          body,
          changedFiles: 0,
          mergedAt: pull.mergedAt ?? null,
          closedAt: pull.closedAt ?? null,
          reviewers: [],
          checks: [],
          mergeCapabilities: { merge: false, squash: false, rebase: false },
          viewerPermissions: {
            actions: [],
            comment: false,
            resolve: false,
            verdicts: [],
            requestReviewers: false,
          },
        })),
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
        Effect.map((pull): ProviderChangeRequestSummary => ({
          number: pull.number,
          title: pull.title,
          url: pull.url,
          headBranch: pull.headBranch,
          baseBranch: pull.baseBranch,
          state: pull.state,
          closedAt: pull.closedAt ?? null,
          mergedAt: pull.mergedAt ?? null,
          updatedAt: pull.updatedAt,
          author: pull.author,
        })),
      ),

    getChangeRequestActivity: (input) =>
      readByNumber({
        operation: "getChangeRequestActivity",
        cwd: input.cwd,
        number: input.number,
        repository: input.repository,
      }).pipe(
        Effect.map(({ pull, commentCount }) => ({
          author: pull.author,
          reviewers: [],
          comments: [],
          commentCount,
          // The CLI reports the comments but this build does not expose their bodies.
          commentsTruncated: commentCount > 0,
          reviewThreads: [],
          commits: [],
        })),
      ),

    getViewerPermissions: (input) =>
      byNumber({
        operation: "getViewerPermissions",
        cwd: input.cwd,
        number: input.number,
        repository: input.repository,
      }).pipe(
        Effect.map(() => ({
          actions: [],
          comment: false,
          resolve: false,
          verdicts: [],
          requestReviewers: false,
        })),
      ),

    getDiff: unsupported("getDiff", "Tangled pull request diffs are not read by this build."),
    runAction: unsupported("runAction", "Tangled pull requests are not acted on by this build."),
    comment: unsupported("comment", "Tangled pull requests are not commented on by this build."),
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
