/**
 * What `tg issue|pr list` and `tg issue|pr view` return, normalized for the provider.
 *
 * @module source-control-tangled/server/tangledPulls
 */
import * as Schema from "effect/Schema";
import { quoteGitPatchPath, unquoteGitPatchPath } from "@t3tools/shared/gitPatchPath";

export const TangledAuthorSchema = Schema.Struct({
  did: Schema.String,
  handle: Schema.optional(Schema.NullOr(Schema.String)),
});
export type TangledAuthor = typeof TangledAuthorSchema.Type;

export const TangledLabelSchema = Schema.Struct({
  name: Schema.String,
  color: Schema.optional(Schema.NullOr(Schema.String)),
  uri: Schema.optional(Schema.NullOr(Schema.String)),
});
export type TangledLabel = typeof TangledLabelSchema.Type;

/** One item of `tg issue list --json` or `tg pr list --json`. */
export const TangledItemSchema = Schema.Struct({
  rkey: Schema.String,
  uri: Schema.String,
  title: Schema.String,
  state: Schema.String,
  author: TangledAuthorSchema,
  createdAt: Schema.String,
  updatedAt: Schema.optional(Schema.NullOr(Schema.String)),
  commentCount: Schema.optional(Schema.NullOr(Schema.Number)),
  sourceBranch: Schema.optional(Schema.NullOr(Schema.String)),
  targetBranch: Schema.optional(Schema.NullOr(Schema.String)),
  head: Schema.optional(Schema.NullOr(Schema.String)),
  roundCount: Schema.optional(Schema.NullOr(Schema.Number)),
  labels: Schema.optional(Schema.Array(TangledLabelSchema)),
  assignees: Schema.optional(Schema.Array(TangledAuthorSchema)),
});
export type TangledItem = typeof TangledItemSchema.Type;

export const TangledItemListSchema = Schema.Struct({
  items: Schema.Array(TangledItemSchema),
  total: Schema.optional(Schema.NullOr(Schema.Number)),
});
export type TangledItemList = typeof TangledItemListSchema.Type;

/** One comment of `tg issue view --comments --json` or `tg pr view --comments --json`. */
export const TangledCommentSchema = Schema.Struct({
  rkey: Schema.String,
  uri: Schema.String,
  cid: Schema.optional(Schema.NullOr(Schema.String)),
  author: TangledAuthorSchema,
  body: Schema.String,
  replyTo: Schema.optional(Schema.NullOr(Schema.String)),
  createdAt: Schema.String,
});
export type TangledComment = typeof TangledCommentSchema.Type;

export const TangledPipelineWorkflowSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  status: Schema.String,
  error: Schema.optional(Schema.NullOr(Schema.String)),
  startedAt: Schema.optional(Schema.NullOr(Schema.String)),
  finishedAt: Schema.optional(Schema.NullOr(Schema.String)),
});
export type TangledPipelineWorkflow = typeof TangledPipelineWorkflowSchema.Type;

export const TangledPipelineTriggerSchema = Schema.Struct({
  action: Schema.optional(Schema.NullOr(Schema.String)),
  pull: Schema.optional(Schema.NullOr(Schema.String)),
  sourceSha: Schema.optional(Schema.NullOr(Schema.String)),
});

/** One pipeline of `tg pipeline list --json`, `tg pr checks --json`, or a view's checks. */
export const TangledPipelineSchema = Schema.Struct({
  id: Schema.String,
  commit: Schema.String,
  createdAt: Schema.optional(Schema.NullOr(Schema.String)),
  trigger: Schema.optional(Schema.NullOr(TangledPipelineTriggerSchema)),
  workflows: Schema.Array(TangledPipelineWorkflowSchema),
});
export type TangledPipeline = typeof TangledPipelineSchema.Type;

export const TangledPipelineListSchema = Schema.Array(TangledPipelineSchema);

export const TangledPatchRoundSchema = Schema.Struct({
  rkey: Schema.String,
  uri: Schema.String,
  cid: Schema.optional(Schema.NullOr(Schema.String)),
  base: Schema.optional(Schema.NullOr(Schema.String)),
  head: Schema.optional(Schema.NullOr(Schema.String)),
  sourceRepo: Schema.optional(Schema.NullOr(Schema.String)),
  sourceBranch: Schema.optional(Schema.NullOr(Schema.String)),
  createdAt: Schema.optional(Schema.NullOr(Schema.String)),
});

/** `tg issue view --json` and `tg pr view --json` share this shape. */
export const TangledViewSchema = Schema.Struct({
  cid: Schema.optional(Schema.NullOr(Schema.String)),
  uri: Schema.optional(Schema.NullOr(Schema.String)),
  rkey: Schema.String,
  title: Schema.String,
  state: Schema.String,
  body: Schema.optional(Schema.NullOr(Schema.String)),
  author: TangledAuthorSchema,
  createdAt: Schema.String,
  sourceBranch: Schema.optional(Schema.NullOr(Schema.String)),
  targetBranch: Schema.optional(Schema.NullOr(Schema.String)),
  base: Schema.optional(Schema.NullOr(Schema.String)),
  head: Schema.optional(Schema.NullOr(Schema.String)),
  roundCid: Schema.optional(Schema.NullOr(Schema.String)),
  roundCount: Schema.optional(Schema.NullOr(Schema.Number)),
  rounds: Schema.optional(Schema.Array(TangledPatchRoundSchema)),
  labels: Schema.optional(Schema.Array(TangledLabelSchema)),
  assignees: Schema.optional(Schema.Array(TangledAuthorSchema)),
  comments: Schema.optional(Schema.Array(TangledCommentSchema)),
  pipelines: Schema.optional(Schema.Array(TangledPipelineSchema)),
});
export type TangledView = typeof TangledViewSchema.Type;

const GIT_HEADER_PATHS = /^("(?:[^"\\]|\\.)*"|a\/.*?) ("(?:[^"\\]|\\.)*"|b\/.*)$/u;
const BINARY_PATCH_LINE = "GIT binary patch";

function binarySummary(headerLines: ReadonlyArray<string>): string | null {
  const header = headerLines[0];
  if (header === undefined || !header.startsWith("diff --git ")) return null;
  const paths = header.slice("diff --git ".length);
  const newFile = headerLines.some((line) => line.startsWith("new file mode "));
  const deleted = headerLines.some((line) => line.startsWith("deleted file mode "));
  const fromLine = headerLines.find((line) => /^(?:rename|copy) from /u.test(line));
  const toLine = headerLines.find((line) => /^(?:rename|copy) to /u.test(line));
  let from: string | undefined;
  let to: string | undefined;
  if (fromLine !== undefined && toLine !== undefined) {
    const oldPath = unquoteGitPatchPath(fromLine.replace(/^(?:rename|copy) from /u, ""));
    const newPath = unquoteGitPatchPath(toLine.replace(/^(?:rename|copy) to /u, ""));
    from = quoteGitPatchPath(`a/${oldPath}`);
    to = quoteGitPatchPath(`b/${newPath}`);
  } else {
    const middle = (paths.length - 1) / 2;
    if (
      Number.isInteger(middle) &&
      paths.startsWith("a/") &&
      paths.startsWith(" b/", middle) &&
      paths.slice(2, middle) === paths.slice(middle + 3)
    ) {
      from = paths.slice(0, middle);
      to = paths.slice(middle + 1);
    } else {
      const match = GIT_HEADER_PATHS.exec(paths);
      if (match !== null) {
        from = match[1];
        to = match[2];
      }
    }
  }
  if (from === undefined || to === undefined) return null;
  if (newFile) from = "/dev/null";
  if (deleted) to = "/dev/null";
  return `Binary files ${from} and ${to} differ`;
}

/**
 * `tg pr diff` embeds Git's base85 binary payloads. Replace their bytes with Git's one-line
 * binary notice so they neither travel to clients nor inflate the read.
 */
export function stripBinaryPatches(patch: string): string {
  if (!patch.includes(BINARY_PATCH_LINE)) return patch;
  const lines = patch.split("\n");
  const kept: Array<string> = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    if (line !== BINARY_PATCH_LINE) {
      kept.push(line);
      index += 1;
      continue;
    }
    let headerStart = kept.length - 1;
    while (headerStart > 0 && !kept[headerStart]!.startsWith("diff --git ")) headerStart -= 1;
    const summary = binarySummary(kept.slice(headerStart));
    if (summary !== null) kept.push(summary);
    index += 1;
    while (index < lines.length && !/^(?:diff --git |From |-- $)/u.test(lines[index]!)) {
      index += 1;
    }
  }
  return kept.join("\n");
}

/** A pull request the provider reads, normalized from a `tg` item or view. */
export interface TangledPull {
  readonly rkey: string;
  readonly uri?: string;
  readonly title: string;
  readonly state: string;
  readonly author?: { readonly did: string; readonly handle: string };
  readonly createdAt: string;
  readonly updatedAt?: string;
  readonly commentCount?: number;
  readonly sourceBranch?: string;
  readonly targetBranch?: string;
  readonly head?: string;
  readonly roundCount?: number;
  readonly labels?: ReadonlyArray<TangledLabel>;
  readonly assignees?: ReadonlyArray<TangledAuthor>;
}

function authorOf(author: TangledAuthor): { readonly did: string; readonly handle: string } {
  return { did: author.did, handle: author.handle ?? author.did };
}

export function pullFromItem(item: TangledItem): TangledPull {
  return {
    rkey: item.rkey,
    uri: item.uri,
    title: item.title,
    state: item.state === "completed" ? "merged" : item.state,
    author: authorOf(item.author),
    createdAt: item.createdAt,
    ...(item.updatedAt ? { updatedAt: item.updatedAt } : {}),
    ...(item.commentCount !== null && item.commentCount !== undefined
      ? { commentCount: item.commentCount }
      : {}),
    ...(item.sourceBranch ? { sourceBranch: item.sourceBranch } : {}),
    ...(item.targetBranch ? { targetBranch: item.targetBranch } : {}),
    ...(item.head ? { head: item.head } : {}),
    ...(item.roundCount !== null && item.roundCount !== undefined
      ? { roundCount: item.roundCount }
      : {}),
    ...(item.labels ? { labels: item.labels } : {}),
    ...(item.assignees ? { assignees: item.assignees } : {}),
  };
}

export function pullFromView(view: TangledView): TangledPull {
  return {
    rkey: view.rkey,
    ...(view.uri ? { uri: view.uri } : {}),
    title: view.title,
    state: view.state === "completed" ? "merged" : view.state,
    author: authorOf(view.author),
    createdAt: view.createdAt,
    ...(view.sourceBranch ? { sourceBranch: view.sourceBranch } : {}),
    ...(view.targetBranch ? { targetBranch: view.targetBranch } : {}),
    ...(view.head ? { head: view.head } : {}),
    ...(view.roundCount !== null && view.roundCount !== undefined
      ? { roundCount: view.roundCount }
      : {}),
    ...(view.labels ? { labels: view.labels } : {}),
    ...(view.assignees ? { assignees: view.assignees } : {}),
  };
}

/** The body Markdown of a view, or an empty string when none was written. */
export function bodyFromView(view: { readonly body?: string | null | undefined }): string {
  return view.body ?? "";
}

/** The pull request number a record key names, or null when it is not numeric. */
export function pullNumber(rkey: string): number | null {
  if (!/^[1-9]\d*$/u.test(rkey)) return null;
  const number = Number(rkey);
  return Number.isSafeInteger(number) ? number : null;
}

/**
 * A repository address below the host, which Tangled writes in two forms: `handle/repo`, and the
 * repository's own DID. Both are served by tangled.org and accepted by git, which is what lets
 * every URL here be derived from the address instead of looked up.
 */
export function isTangledRepositoryDid(address: string): boolean {
  return /^did:[a-z0-9]+:[a-z0-9]+$/iu.test(address.trim());
}
