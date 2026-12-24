/**
 * Tangled's issue tracker over the `tg` CLI. Issues share Tangled's ticket record with pull
 * requests; this adapter exposes the issue subset as a tracker.
 *
 * @module source-control-tangled/server/TangledIssueTracker
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  IssueTrackerKind,
  type IssueCapabilities,
  type IssueComment,
  type IssueViewerPermissions,
} from "@t3tools/contracts/issue";
import {
  IssueTrackerError,
  type IssueTrackerApi,
  type TrackerIssueDetail,
  type TrackerIssueLink,
  type TrackerIssuePage,
  type TrackerIssueSummary,
} from "@t3tools/source-control-core/server/IssueTracker";

import {
  activeTangledLogin,
  TangledAuthStatusSchema,
  TangledRepositorySchema,
  TangledCli,
  type TangledCliError,
} from "./TangledCli.ts";
import {
  bodyFromView,
  TangledItemListSchema,
  TangledViewSchema,
  type TangledItem,
  type TangledView,
} from "./tangledPulls.ts";

const KIND = IssueTrackerKind.make("tangled");

const CAPABILITIES: IssueCapabilities = {
  create: true,
  edit: true,
  comment: true,
  labels: false,
  assignees: false,
  reactions: false,
  templates: false,
  linkedPullRequests: false,
  events: false,
  search: false,
};

const PERMISSIONS: IssueViewerPermissions = {
  setState: true,
  comment: true,
  edit: true,
  labels: false,
  assignees: false,
};

const STATES = [
  { category: "open" as const, name: "open" },
  { category: "closed" as const, name: "closed" },
];

const CreatedIssueSchema = Schema.Struct({
  uri: Schema.String,
  rkey: Schema.optional(Schema.NullOr(Schema.String)),
});

const issueUrl = (scope: string, key: string) => `https://tangled.org/${scope}/issues/${key}`;
const issueDisplayKey = (key: string) => `#${key}`;

type IssueSummarySource = Pick<
  TangledItem,
  "rkey" | "title" | "state" | "author" | "createdAt" | "labels" | "assignees"
> &
  Partial<Pick<TangledItem, "updatedAt" | "commentCount">>;

function summaryOf(scope: string, item: IssueSummarySource): TrackerIssueSummary {
  const closed = item.state !== "open";
  return {
    key: item.rkey,
    displayKey: issueDisplayKey(item.rkey),
    title: item.title,
    url: issueUrl(scope, item.rkey),
    author: {
      login: item.author.handle ?? item.author.did,
      name: null,
      avatarUrl: null,
    },
    state: closed ? { category: "closed", name: "closed" } : { category: "open", name: "open" },
    createdAt: item.createdAt,
    updatedAt: item.updatedAt ?? item.createdAt,
    closedAt: null,
    assignees: (item.assignees ?? []).map((assignee) => ({
      login: assignee.handle ?? assignee.did,
      name: null,
      avatarUrl: null,
    })),
    labels: (item.labels ?? []).map((label) => ({ name: label.name, color: label.color ?? null })),
    commentCount: item.commentCount ?? 0,
  };
}

function commentsOf(view: TangledView, scope: string, key: string): ReadonlyArray<IssueComment> {
  const ordered = [...(view.comments ?? [])].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return ordered.map((comment) => ({
    id: comment.uri,
    author: {
      login: comment.author.handle ?? comment.author.did,
      name: null,
      avatarUrl: null,
    },
    body: comment.body,
    createdAt: comment.createdAt,
    url: `${issueUrl(scope, key)}#comment-${comment.rkey}`,
  }));
}

const reasonFor = (error: TangledCliError): IssueTrackerError["reason"] =>
  error.reason === "missing-cli"
    ? "missing-tool"
    : error.reason === "authentication"
      ? "unauthenticated"
      : error.reason === "invalid-response"
        ? "failed"
        : "failed";

export const make: Effect.Effect<IssueTrackerApi, never, TangledCli> = Effect.gen(function* () {
  const cli = yield* TangledCli;

  const failure = (operation: string, cause: TangledCliError) =>
    new IssueTrackerError({
      tracker: KIND,
      operation,
      reason: reasonFor(cause),
      detail: cause.detail,
      cause,
    });

  const viewerAccount = (cwd: string) =>
    cli.runJson({ cwd, args: ["auth", "status"], schema: TangledAuthStatusSchema }).pipe(
      Effect.mapError((cause) => failure("getViewer", cause)),
      Effect.flatMap((status) => {
        const login = activeTangledLogin(status);
        return login !== undefined
          ? Effect.succeed(login)
          : Effect.fail(
              new IssueTrackerError({
                tracker: KIND,
                operation: "getViewer",
                reason: "unauthenticated",
                detail: "Run `tg auth login <handle>` to sign in to Tangled.",
              }),
            );
      }),
    );

  const viewer = (cwd: string) =>
    viewerAccount(cwd).pipe(Effect.map((status) => status.handle ?? status.did ?? "unknown"));

  const resolveIssueScope = Effect.fn("TangledIssueTracker.resolveIssueScope")(function* (input: {
    readonly cwd: string;
    readonly scope: string;
  }) {
    if (!input.scope.trim().toLowerCase().startsWith("did:")) return null;
    const repository = yield* cli
      .runJson({
        cwd: input.cwd,
        args: ["repo", "view", input.scope],
        schema: TangledRepositorySchema,
      })
      .pipe(Effect.mapError((cause) => failure("resolveIssueScope", cause)));
    const owner = repository.author?.trim();
    const name = repository.name.trim();
    return owner && name ? `${owner}/${name}`.toLowerCase() : null;
  });

  const list = Effect.fn("TangledIssueTracker.listIssues")(function* (input: {
    readonly cwd: string;
    readonly host: string;
    readonly scope: string;
    readonly state: "all" | "open" | "closed";
    readonly limit: number;
    readonly involvement: "all" | "assigned" | "authored" | "mentioned";
    readonly viewer?: string | undefined;
    readonly assignee?: string | undefined;
    readonly query?: string | undefined;
    readonly labels?: ReadonlyArray<string> | undefined;
    readonly sort: "updated" | "created";
  }) {
    const limit = Math.min(Math.max(input.limit, 1), 1000);
    const args = ["issue", "list", input.scope];
    if (input.state !== "all") args.push("--state", input.state);
    args.push("--limit", String(limit), "--order", "desc");
    const page = yield* cli
      .runJson({
        cwd: input.cwd,
        args,
        schema: TangledItemListSchema,
      })
      .pipe(Effect.mapError((cause) => failure("listIssues", cause)));
    const account =
      input.involvement === "assigned" || input.assignee !== undefined
        ? yield* viewerAccount(input.cwd).pipe(Effect.orElseSucceed(() => undefined))
        : undefined;
    const named = (value: string) =>
      value === input.viewer || value === account?.handle || value === account?.did;
    const query = input.query?.trim().toLowerCase() ?? "";
    const assignee = input.assignee;
    const labels = (input.labels ?? []).map((label) => label.trim().toLowerCase());
    const items = page.items
      .map((item) => summaryOf(input.scope, item))
      .filter((issue) => {
        if (input.involvement === "authored") {
          return issue.author !== null && named(issue.author.login);
        }
        if (input.involvement === "assigned") {
          return issue.assignees.some((candidate) => named(candidate.login));
        }
        if (input.involvement === "mentioned") return false;
        if (
          assignee !== undefined &&
          !issue.assignees.some((candidate) => candidate.login === assignee || named(assignee))
        ) {
          return false;
        }
        if (
          labels.length > 0 &&
          !labels.every((label) =>
            issue.labels.some((candidate) => candidate.name.toLowerCase() === label),
          )
        ) {
          return false;
        }
        if (query.length > 0 && !issue.title.toLowerCase().includes(query)) return false;
        return true;
      });
    return { items: items.slice(0, limit), nextCursor: null } satisfies TrackerIssuePage;
  });

  const readDetail = Effect.fn("TangledIssueTracker.getIssue")(function* (input: {
    readonly cwd: string;
    readonly host: string;
    readonly scope: string;
    readonly key: string;
  }) {
    const view = yield* cli
      .runJson({
        cwd: input.cwd,
        args: ["issue", "view", input.key, "-R", input.scope, "--comments"],
        schema: TangledViewSchema,
      })
      .pipe(Effect.mapError((cause) => failure("getIssue", cause)));
    const summary = summaryOf(input.scope, view);
    const comments = commentsOf(view, input.scope, input.key);
    const detail: TrackerIssueDetail = {
      ...summary,
      body: bodyFromView(view),
      viewer: yield* viewer(input.cwd).pipe(Effect.orElseSucceed(() => null)),
      viewerPermissions: PERMISSIONS,
      states: STATES,
      comments,
      commentCount: comments.length,
      commentsCursor: null,
      events: [],
      linkedPullRequests: [],
    };
    return detail;
  });

  const issueTarget = (input: {
    readonly cwd: string;
    readonly host: string;
    readonly scope: string;
    readonly key: string;
  }) => ({ cwd: input.cwd, host: input.host, scope: input.scope, key: input.key });

  const write = (
    operation: string,
    input: {
      readonly cwd: string;
      readonly scope: string;
      readonly args: ReadonlyArray<string>;
    },
  ) =>
    cli
      .run({ cwd: input.cwd, args: [...input.args, "-R", input.scope] })
      .pipe(Effect.mapError((cause) => failure(operation, cause)));

  return {
    kind: KIND,
    capabilities: CAPABILITIES,
    getViewer: (input) => viewer(input.cwd),
    resolveIssueScope: (input) => resolveIssueScope({ cwd: input.cwd, scope: input.scope }),
    listIssues: (input) =>
      list({
        cwd: input.cwd,
        host: input.host,
        scope: input.scope,
        state: input.state,
        limit: input.limit,
        involvement: input.involvement === "all" ? "all" : input.involvement,
        viewer: input.involvement === "all" ? undefined : input.viewer,
        assignee: input.assignee,
        query: input.query,
        labels: input.labels,
        sort: input.sort,
      }),
    getIssue: (input) => readDetail(issueTarget(input)),
    getIssueLink: (input) =>
      readDetail(issueTarget(input)).pipe(
        Effect.map((detail): TrackerIssueLink => ({
          title: detail.title,
          url: detail.url,
          displayKey: detail.displayKey,
        })),
      ),
    getComments: () => Effect.succeed({ comments: [], nextCursor: null }),
    create: Effect.fn("TangledIssueTracker.create")(function* (input) {
      const created = yield* cli
        .runJson({
          cwd: input.cwd,
          args: ["issue", "create", input.title, "--body", input.body, "-R", input.scope],
          schema: CreatedIssueSchema,
        })
        .pipe(Effect.mapError((cause) => failure("create", cause)));
      const key = created.rkey?.trim() || created.uri.split("/").at(-1) || created.uri;
      return {
        key,
        displayKey: issueDisplayKey(key),
        url: issueUrl(input.scope, key),
      };
    }),
    comment: (input) =>
      write("comment", {
        cwd: input.cwd,
        scope: input.scope,
        args: ["issue", "comment", input.key, "--body", input.body],
      }),
    update: Effect.fn("TangledIssueTracker.update")(function* (input) {
      if (input.title === undefined && input.body === undefined) return;
      const args = ["issue", "edit", input.key];
      if (input.title !== undefined) args.push("--title", input.title);
      if (input.body !== undefined) args.push("--body", input.body);
      yield* write("update", {
        cwd: input.cwd,
        scope: input.scope,
        args,
      });
    }),
    setState: (input) =>
      write("setState", {
        cwd: input.cwd,
        scope: input.scope,
        args: ["issue", input.state === "closed" ? "close" : "reopen", input.key],
      }),
  };
});
