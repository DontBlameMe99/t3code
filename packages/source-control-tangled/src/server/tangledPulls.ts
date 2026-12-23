/**
 * What `tangled pull list` and `tangled pull view` return, and how one pull request is placed in
 * the order tangled.org numbered them in.
 *
 * @module source-control-tangled/server/tangledPulls
 */
import * as Schema from "effect/Schema";
import { decodeHTML } from "entities";

const MarkdownSchema = Schema.Struct({ text: Schema.String });

const TangledAuthorSchema = Schema.Struct({
  did: Schema.String,
  handle: Schema.optional(Schema.NullOr(Schema.String)),
});

/** One item of `tangled pull list -T json` or `tangled pull view -T json`. */
export const TangledTicketSchema = Schema.Struct({
  uri: Schema.String,
  state: Schema.String,
  author: TangledAuthorSchema,
  value: Schema.Struct({
    title: MarkdownSchema,
    body: Schema.optional(Schema.NullOr(MarkdownSchema)),
    createdAt: Schema.String,
    targetBranch: Schema.optional(Schema.NullOr(Schema.String)),
    tangledLabels: Schema.optional(Schema.Array(Schema.Struct({ key: Schema.String }))),
    assignees: Schema.optional(Schema.Array(Schema.String)),
  }),
});
export type TangledTicket = typeof TangledTicketSchema.Type;

export const TangledPullListSchema = Schema.Array(TangledTicketSchema);

export const TangledViewDiffSchema = Schema.Struct({
  text: Schema.String,
  base: Schema.optional(Schema.NullOr(Schema.String)),
  head: Schema.optional(Schema.NullOr(Schema.String)),
});

export const TangledCommentSchema = Schema.Struct({
  uri: Schema.String,
  cid: Schema.optional(Schema.NullOr(Schema.String)),
  body: Schema.optional(Schema.NullOr(MarkdownSchema)),
  createdAt: Schema.String,
  editor: Schema.optional(Schema.NullOr(Schema.String)),
});
export type TangledComment = typeof TangledCommentSchema.Type;

export const TangledPipelineWorkflowSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  status: Schema.String,
  startedAt: Schema.optional(Schema.NullOr(Schema.String)),
  finishedAt: Schema.optional(Schema.NullOr(Schema.String)),
  error: Schema.optional(Schema.NullOr(Schema.String)),
});
export type TangledPipelineWorkflow = typeof TangledPipelineWorkflowSchema.Type;

export const TangledPipelineSchema = Schema.Struct({
  id: Schema.String,
  commit: Schema.String,
  createdAt: Schema.String,
  trigger: Schema.Struct({
    action: Schema.optional(Schema.NullOr(Schema.String)),
    pull: Schema.optional(Schema.NullOr(Schema.String)),
    sourceSha: Schema.optional(Schema.NullOr(Schema.String)),
  }),
  workflows: Schema.Array(TangledPipelineWorkflowSchema),
});
export type TangledPipeline = typeof TangledPipelineSchema.Type;

export const TangledPipelineListSchema = Schema.Array(TangledPipelineSchema);

export const TangledPullViewSchema = Schema.Struct({
  ...TangledTicketSchema.fields,
  diff: Schema.optional(Schema.NullOr(TangledViewDiffSchema)),
  comments: Schema.optional(Schema.Array(TangledCommentSchema)),
});

/** A pull request the provider reads, normalized from the CLI's ticket record. */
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
  readonly labels?: ReadonlyArray<{ readonly key: string }>;
  readonly assignees?: ReadonlyArray<string>;
}

export function pullFromTicket(ticket: TangledTicket): TangledPull {
  return {
    rkey: ticket.uri.split("/").at(-1) ?? ticket.uri,
    uri: ticket.uri,
    title: ticket.value.title.text,
    state: ticket.state === "completed" ? "merged" : ticket.state,
    author: {
      did: ticket.author.did,
      handle: ticket.author.handle ?? ticket.author.did,
    },
    createdAt: ticket.value.createdAt,
    ...(ticket.value.targetBranch ? { targetBranch: ticket.value.targetBranch } : {}),
    ...(ticket.value.tangledLabels ? { labels: ticket.value.tangledLabels } : {}),
    ...(ticket.value.assignees ? { assignees: ticket.value.assignees } : {}),
  };
}

/** The body Markdown of a pull request view, or an empty string when none was written. */
export function bodyFromTicket(ticket: TangledTicket): string {
  return ticket.value.body?.text ?? "";
}

export interface ParsedSourceBranch {
  readonly branch: string;
  /** The fork's repository address when the branch lives outside the target repository. */
  readonly repository?: string;
}

/**
 * `tangled` spells a fork's source branch as `OWNER/NAME:BRANCH` (or `DID:BRANCH`). Branches
 * cannot contain a colon, so the last one separates the repository from the branch name.
 */
export function parseSourceBranch(value: string): ParsedSourceBranch {
  const trimmed = value.trim();
  const separator = trimmed.lastIndexOf(":");
  if (separator === -1) return { branch: trimmed };
  const repository = trimmed.slice(0, separator);
  const branch = trimmed.slice(separator + 1);
  return repository.length > 0 ? { branch, repository } : { branch };
}

/**
 * A repository address below the host, which Tangled writes in two forms: `handle/repo`, and the
 * repository's own DID. Both are served by tangled.org and accepted by git, which is what lets
 * every URL here be derived from the address instead of looked up.
 */
export function isTangledRepositoryDid(address: string): boolean {
  return /^did:[a-z0-9]+:[a-z0-9]+$/iu.test(address.trim());
}

/** A pull request and its position, counting from one, among every pull request in the repo. */
export interface NumberedPull {
  readonly pull: TangledPull;
  readonly index: number;
}

/**
 * Record keys are time-sortable, so ordering by them is the order the host created its records
 * in — the order its numbering follows.
 */
export function numberPulls(items: ReadonlyArray<TangledPull>): ReadonlyArray<NumberedPull> {
  return [...items]
    .sort((a, b) => (a.rkey < b.rkey ? -1 : a.rkey > b.rkey ? 1 : 0))
    .map((pull, at) => ({ pull, index: at + 1 }));
}

const normalizedTitle = (title: string) => title.replace(/\s+/gu, " ").trim();
const sameTitle = (a: string, b: string) => normalizedTitle(a) === normalizedTitle(b);

/**
 * The per-repository offset tangled.org's numbering carries beyond the records returned by the
 * list command, learned from the numbers it prints on the repository's own page. Two rows
 * agreeing is the evidence that one offset holds across the list; one row is a guess and none
 * is no answer, so both read as unknown rather than as a number that may be wrong.
 */
export function offsetFromRows(
  rows: ReadonlyArray<{ readonly number: number; readonly title: string }>,
  pulls: ReadonlyArray<NumberedPull>,
): number | null {
  const matched = rows
    .map((row) => ({
      number: row.number,
      matches: pulls.filter((entry) => sameTitle(entry.pull.title, row.title)),
    }))
    .filter((row) => row.matches.length > 0);
  const [first, ...rest] = matched;
  if (first === undefined) return null;
  // Titles can repeat. Keep every possible match until the other rows disambiguate it.
  let candidates = new Set(first.matches.map((entry) => first.number - entry.index));
  for (const row of rest) {
    const offsets = new Set(row.matches.map((entry) => row.number - entry.index));
    candidates = new Set([...candidates].filter((offset) => offsets.has(offset)));
  }
  if (candidates.size !== 1) return null;
  const offset = [...candidates][0]!;
  if (new Set(matched.map((row) => row.number)).size >= 2) return offset;
  // A single row is accepted only when it uniquely identifies the newest record.
  if (first.matches.length === 1 && first.matches[0]!.index === pulls.length) return offset;
  return null;
}

/** The `(number, title)` rows a tangled.org pull request page prints for a repository. */
export function parsePullPageRows(
  html: string,
  repository: string,
): ReadonlyArray<{ readonly number: number; readonly title: string }> {
  const escaped = repository.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const pattern = new RegExp(`<a href="/${escaped}/pulls/(\\d+)"[^>]*>([\\s\\S]*?)</a>`, "gu");
  const rows: Array<{ number: number; title: string }> = [];
  for (const match of html.matchAll(pattern)) {
    const number = Number(match[1]);
    const title = decodeHTML((match[2] ?? "").replace(/<[^>]+>/gu, ""))
      .replace(/\s+/gu, " ")
      .trim()
      .replace(/\s*#\d+$/u, "");
    if (Number.isSafeInteger(number) && number > 0 && title.length > 0) {
      rows.push({ number, title });
    }
  }
  return rows;
}
