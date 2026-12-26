/**
 * Tangled's issue tracker over the official `tangled` CLI. Issues share Tangled's ticket record
 * with pull requests; this adapter exposes the issue subset as a tracker.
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
  TangledCli,
  type TangledCliError,
} from "./TangledCli.ts";
import {
  bodyFromTicket,
  pullFromTicket,
  TangledPullListSchema,
  TangledPullViewSchema,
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
  url: Schema.optional(Schema.NullOr(Schema.String)),
});

const issueUrl = (scope: string, key: string) => `https://tangled.org/${scope}/issues/${key}`;
const issueDisplayKey = (key: string) => `#${key}`;

function summaryOf(
  scope: string,
  ticket: Parameters<typeof pullFromTicket>[0],
): TrackerIssueSummary {
  const issue = pullFromTicket(ticket);
  const closed = issue.state === "closed" || issue.state === "merged";
  return {
    key: issue.rkey,
    displayKey: issueDisplayKey(issue.rkey),
    title: issue.title,
    url: issueUrl(scope, issue.rkey),
    author:
      issue.author === undefined
        ? null
        : { login: issue.author.handle, name: null, avatarUrl: null },
    state: closed ? { category: "closed", name: "closed" } : { category: "open", name: "open" },
    createdAt: issue.createdAt,
    updatedAt: issue.updatedAt ?? issue.createdAt,
    closedAt: null,
    assignees: (issue.assignees ?? []).map((did) => ({
      login: did,
      name: null,
      avatarUrl: null,
    })),
    labels: (issue.labels ?? []).map((label) => ({ name: label.key, color: null })),
    commentCount: 0,
  };
}

function commentsOf(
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
  scope: string,
  key: string,
): ReadonlyArray<IssueComment> {
  const ordered = [...(view.comments ?? [])].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return ordered.map((comment) => {
    const rkey = comment.uri.split("/").at(-1) ?? comment.uri;
    return {
      id: comment.uri,
      author: { login: comment.editor ?? "unknown", name: null, avatarUrl: null },
      body: comment.body?.text ?? "",
      createdAt: comment.createdAt,
      url: `${issueUrl(scope, key)}#comment-${rkey}`,
    };
  });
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
      Effect.flatMap((logins) => {
        const login = activeTangledLogin(logins);
        return login !== undefined && login.valid && login.status !== "expired"
          ? Effect.succeed(login)
          : Effect.fail(
              new IssueTrackerError({
                tracker: KIND,
                operation: "getViewer",
                reason: "unauthenticated",
                detail: "Run `tangled auth login <handle>` to sign the Tangled CLI in.",
              }),
            );
      }),
    );

  const viewer = (cwd: string) =>
    viewerAccount(cwd).pipe(Effect.map((login) => login.handle ?? login.did));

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
    const tickets = yield* cli
      .runJson({
        cwd: input.cwd,
        args: [
          "issue",
          "list",
          "-R",
          input.scope,
          "--state",
          input.state,
          "--limit",
          String(limit),
          "--order",
          "newest",
        ],
        schema: TangledPullListSchema,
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
    const items = tickets
      .map((ticket) => summaryOf(input.scope, ticket))
      .filter((issue) => {
        if (input.involvement === "authored") {
          return issue.author !== null && named(issue.author.login);
        }
        if (input.involvement === "assigned") {
          return issue.assignees.some((assignee) => named(assignee.login));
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
        schema: TangledPullViewSchema,
      })
      .pipe(Effect.mapError((cause) => failure("getIssue", cause)));
    const summary = summaryOf(input.scope, view);
    const comments = commentsOf(view, input.scope, input.key);
    const detail: TrackerIssueDetail = {
      ...summary,
      body: bodyFromTicket(view),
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
      readonly stdin?: string;
    },
  ) =>
    cli
      .run({
        cwd: input.cwd,
        args: ["-R", input.scope, ...input.args],
        ...(input.stdin === undefined ? {} : { stdin: input.stdin }),
      })
      .pipe(Effect.mapError((cause) => failure(operation, cause)));

  return {
    kind: KIND,
    capabilities: CAPABILITIES,
    getViewer: (input) => viewer(input.cwd),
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
          args: ["-R", input.scope, "issue", "create", "--title", input.title, "--body", "-"],
          stdin: input.body,
          schema: CreatedIssueSchema,
        })
        .pipe(Effect.mapError((cause) => failure("create", cause)));
      const key = created.uri.split("/").at(-1) ?? created.uri;
      return {
        key,
        displayKey: issueDisplayKey(key),
        url: created.url?.trim() ? created.url : issueUrl(input.scope, key),
      };
    }),
    comment: (input) =>
      write("comment", {
        cwd: input.cwd,
        scope: input.scope,
        args: ["comment", "create", input.key, "--body", "-"],
        stdin: input.body,
      }),
    update: Effect.fn("TangledIssueTracker.update")(function* (input) {
      const args = ["issue", "edit", input.key];
      if (input.title !== undefined) args.push("--title", input.title);
      if (input.body !== undefined) args.push("--body", "-");
      yield* write("update", {
        cwd: input.cwd,
        scope: input.scope,
        args,
        ...(input.body === undefined ? {} : { stdin: input.body }),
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
