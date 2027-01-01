import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type { VcsError } from "@t3tools/contracts/vcs";
import { decodeJsonResult } from "@t3tools/shared/schemaJson";

import { readSourceControlHostSettings } from "@t3tools/source-control-core/shared/definition";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";

import * as TangledClient from "../shared/definition.ts";

/** `tg` is one binary on PATH; nothing here installs or updates it. */
export const TG_CLI = "tg";

const DEFAULT_TIMEOUT_MS = 30_000;
// Most `tg` commands stay small; pull request diffs use a larger cap because `tg` embeds binary patches.
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

export class TangledCliError extends Schema.TaggedError<TangledCliError>()("TangledCliError", {
  cwd: Schema.String,
  detail: Schema.String,
  reason: Schema.optional(
    Schema.Literals(["missing-cli", "authentication", "invalid-response", "failed"]),
  ),
  cause: Schema.optional(Schema.Defect()),
}) {}

/** `tg auth status --json` describes the active account. */
export const TangledAuthStatusSchema = Schema.Struct({
  authenticated: Schema.Boolean,
  status: Schema.optional(Schema.String),
  did: Schema.optional(Schema.String),
  handle: Schema.optional(Schema.String),
  pinned: Schema.optional(Schema.Boolean),
  controllerDid: Schema.optional(Schema.String),
  controllerHandle: Schema.optional(Schema.String),
});
export type TangledAuthStatus = typeof TangledAuthStatusSchema.Type;

/** The active login when the session is signed in and not expired. */
export function activeTangledLogin(status: TangledAuthStatus): TangledAuthStatus | undefined {
  const session = status.status?.toLowerCase();
  return status.authenticated && session !== "expired" && session !== "unknown"
    ? status
    : undefined;
}

/** `tg repo view --json` describes a repository; `repo create` answers with the same shape. */
export const TangledRepositorySchema = Schema.Struct({
  name: Schema.String,
  author: Schema.optional(Schema.NullOr(Schema.String)),
  repoDid: Schema.optional(Schema.NullOr(Schema.String)),
  knot: Schema.optional(Schema.NullOr(Schema.String)),
  description: Schema.optional(Schema.NullOr(Schema.String)),
  defaultBranch: Schema.optional(Schema.NullOr(Schema.String)),
  uri: Schema.optional(Schema.NullOr(Schema.String)),
});

/**
 * `tg` reports a failure as `Error: <message>` on stderr and exits non-zero. Other diagnostics,
 * such as hints, follow it on later lines and are not what went wrong.
 */
function tgErrorMessage(result: {
  readonly stderr: string;
  readonly stdout: string;
}): string | undefined {
  for (const text of [result.stderr, result.stdout]) {
    const line = text
      .split(/\r?\n/u)
      .map((entry) => entry.trim())
      .find((entry) => entry.length > 0 && !/^warning:/iu.test(entry));
    if (line !== undefined) return line.replace(/^error:\s*/iu, "");
  }
  return undefined;
}

const isTangledCliErrorSchema = Schema.is(TangledCliError);

export function isTangledCliError(cause: unknown): cause is TangledCliError {
  return isTangledCliErrorSchema(cause);
}

function fromVcsError(cwd: string, cause: VcsError): TangledCliError {
  if (cause._tag === "VcsProcessSpawnError") {
    return new TangledCliError({
      cwd,
      reason: "missing-cli",
      detail:
        "`tg` is required but was not found on the server PATH. Install it from https://tangled.org/aly.gg/tg.",
      cause,
    });
  }
  if (cause._tag === "VcsProcessExitError" && cause.failureKind === "authentication") {
    return new TangledCliError({
      cwd,
      reason: "authentication",
      detail: "`tg` is not signed in. Run `tg auth login <handle>` and retry.",
      cause,
    });
  }
  return new TangledCliError({ cwd, reason: "failed", detail: "`tg` failed.", cause });
}

export class TangledCli extends Context.Service<
  TangledCli,
  {
    /** Runs `tg <args> --json` and decodes stdout with `schema`. */
    readonly runJson: <S extends Schema.Codec<unknown, unknown, never, never>>(input: {
      readonly cwd: string;
      readonly args: ReadonlyArray<string>;
      readonly schema: S;
    }) => Effect.Effect<S["Type"], TangledCliError>;
    /**
     * Runs `tg <args>` and reports only whether it succeeded, for a command whose output this
     * build does not read, such as creating a pull request.
     */
    readonly run: (input: {
      readonly cwd: string;
      readonly args: ReadonlyArray<string>;
    }) => Effect.Effect<void, TangledCliError>;
    /** Runs `tg <args>` and returns stdout even when it was cut at the output limit. */
    readonly runText: (input: {
      readonly cwd: string;
      readonly args: ReadonlyArray<string>;
      readonly maxOutputBytes?: number;
    }) => Effect.Effect<{ readonly stdout: string; readonly truncated: boolean }, TangledCliError>;
  }
>()("@t3tools/source-control-tangled/server/TangledCli") {}

/**
 * The configuration `tg` reads for the appview and the knot, through its environment variables.
 * A blank field leaves it unset, which lets `tg` use its own config.toml.
 */
function environmentConfig(
  knot: string,
  appview: string,
): { readonly env: Record<string, string>; readonly args: ReadonlyArray<string> } {
  const env: Record<string, string> = {};
  if (appview.trim().length > 0) env.TG_APPVIEW = appview.trim();
  if (knot.trim().length > 0) env.TG_KNOT = knot.trim();
  return { args: [], env };
}

const make = Effect.gen(function* () {
  const { process, settings: hostSettings } = yield* SourceControlHost.SourceControlHost;

  /**
   * Read per call rather than once: a knot or appview saved in settings applies to the next
   * command without restarting the server. A settings read that fails falls back to the defaults
   * the schema already carries.
   */
  const environmentConfig_ = Effect.fn("TangledCli.environmentConfig")(function* () {
    const saved = yield* hostSettings.get.pipe(
      Effect.map((value) => value.sourceControlHosts[TangledClient.definition.kind]),
      Effect.orElseSucceed(() => undefined),
    );
    const { knot, appview } = readSourceControlHostSettings(TangledClient.settings, saved);
    return environmentConfig(knot, appview);
  });

  /**
   * Runs `tg` with the configured appview and knot, and fails on a non-zero exit. The exit is read
   * here rather than by the host, because `tg` puts the reason it failed on stderr, where the
   * host's own failure detail does not carry it.
   */
  const runText = Effect.fn("TangledCli.runText")(function* (input: {
    readonly cwd: string;
    readonly args: ReadonlyArray<string>;
    readonly maxOutputBytes?: number;
  }) {
    const { args: configArgs, env } = yield* environmentConfig_();
    const result = yield* process
      .run({
        operation: "TangledCli.execute",
        command: TG_CLI,
        args: [...configArgs, ...input.args],
        cwd: input.cwd,
        env,
        timeoutMs: DEFAULT_TIMEOUT_MS,
        maxOutputBytes: input.maxOutputBytes ?? MAX_OUTPUT_BYTES,
        allowNonZeroExit: true,
      })
      .pipe(Effect.mapError((cause: VcsError) => fromVcsError(input.cwd, cause)));
    if (result.exitCode !== 0) {
      const detail = tgErrorMessage(result) ?? `tg ${input.args[0] ?? ""} failed.`;
      const authentication =
        /invalid_grant|not authenticated|not logged in|session expired|oauth permissions changed|signed out|revoked|deactivated|expired/iu.test(
          detail,
        );
      return yield* new TangledCliError({
        cwd: input.cwd,
        reason: authentication ? "authentication" : "failed",
        detail:
          authentication && !/auth login/iu.test(detail)
            ? `${detail} Run \`tg auth login <handle>\` and retry.`
            : detail,
      });
    }
    return { stdout: result.stdout, truncated: result.stdoutTruncated };
  });

  const invoke = Effect.fn("TangledCli.invoke")(function* (input: {
    readonly cwd: string;
    readonly args: ReadonlyArray<string>;
  }) {
    const { stdout, truncated } = yield* runText(input);
    if (truncated) {
      return yield* new TangledCliError({
        cwd: input.cwd,
        reason: "invalid-response",
        detail: `tg ${input.args[0] ?? ""} output exceeded ${MAX_OUTPUT_BYTES} bytes and was truncated.`,
      });
    }
    return stdout;
  });

  const runJson: TangledCli["Service"]["runJson"] = (input) =>
    invoke({
      cwd: input.cwd,
      args: [...input.args, "--json"],
    }).pipe(
      Effect.flatMap((stdout) => {
        const decoded = decodeJsonResult(input.schema)(stdout);
        if (Result.isSuccess(decoded)) return Effect.succeed(decoded.success);
        return Effect.fail(
          new TangledCliError({
            cwd: input.cwd,
            reason: "invalid-response",
            detail: `tg ${input.args[0] ?? ""} returned output this build does not read.`,
          }),
        );
      }),
    );

  const run: TangledCli["Service"]["run"] = (input) =>
    invoke({
      cwd: input.cwd,
      args: input.args,
    }).pipe(Effect.asVoid);

  return TangledCli.of({ runJson, run, runText });
});

export const layer = Layer.effect(TangledCli, make);
