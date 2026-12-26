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

/** `tangled` is one binary on PATH; nothing here installs or updates it. */
export const TANGLED_CLI = "tangled";

const DEFAULT_TIMEOUT_MS = 30_000;

export class TangledCliError extends Schema.TaggedError<TangledCliError>()("TangledCliError", {
  cwd: Schema.String,
  detail: Schema.String,
  reason: Schema.optional(
    Schema.Literals(["missing-cli", "authentication", "invalid-response", "failed"]),
  ),
  cause: Schema.optional(Schema.Defect()),
}) {}

/** One entry of `tangled auth status -T json`. */
export const TangledLoginSchema = Schema.Struct({
  current: Schema.Boolean,
  handle: Schema.String,
  did: Schema.String,
  method: Schema.optional(Schema.String),
  via: Schema.optional(Schema.String),
  valid: Schema.Boolean,
  status: Schema.String,
});
export type TangledLogin = typeof TangledLoginSchema.Type;

/** `tangled auth status -T json` lists each signed-in account. */
export const TangledAuthStatusSchema = Schema.Array(TangledLoginSchema);

/** The account the CLI acts as when none is named explicitly. */
export function activeTangledLogin(logins: ReadonlyArray<TangledLogin>): TangledLogin | undefined {
  return logins.find((login) => login.current) ?? logins[0];
}

/** `tangled repo view -T json` describes a repository; `repo create` answers with the same name. */
export const TangledRepositorySchema = Schema.Struct({
  name: Schema.String,
  did: Schema.optional(Schema.String),
  owner: Schema.optional(Schema.NullOr(Schema.String)),
  ownerHandle: Schema.optional(Schema.NullOr(Schema.String)),
  knot: Schema.optional(Schema.NullOr(Schema.String)),
  description: Schema.optional(Schema.NullOr(Schema.String)),
  defaultBranch: Schema.optional(Schema.NullOr(Schema.String)),
  url: Schema.optional(Schema.NullOr(Schema.String)),
  uri: Schema.optional(Schema.NullOr(Schema.String)),
});

/**
 * `tangled` reports a failure as `Error: <message>` on stderr and exits non-zero. Other
 * diagnostics, such as hints, follow it on later lines and are not what went wrong.
 */
function tangledErrorMessage(result: {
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
      detail: "Tangled CLI (`tangled`) is required but was not found on the server PATH.",
      cause,
    });
  }
  if (cause._tag === "VcsProcessExitError" && cause.failureKind === "authentication") {
    return new TangledCliError({
      cwd,
      reason: "authentication",
      detail: "Tangled CLI is not signed in. Run `tangled auth login <handle>` and retry.",
      cause,
    });
  }
  return new TangledCliError({ cwd, reason: "failed", detail: "Tangled CLI failed.", cause });
}

export class TangledCli extends Context.Service<
  TangledCli,
  {
    /** Runs `tangled <args> -T <template>` and decodes stdout with `schema`. */
    readonly runJson: <S extends Schema.Codec<unknown, unknown, never, never>>(input: {
      readonly cwd: string;
      readonly args: ReadonlyArray<string>;
      readonly schema: S;
      readonly template?: string;
      readonly stdin?: string;
    }) => Effect.Effect<S["Type"], TangledCliError>;
    /**
     * Runs `tangled <args>` and reports only whether it succeeded, for a command whose output
     * this build does not read, such as creating a pull request.
     */
    readonly run: (input: {
      readonly cwd: string;
      readonly args: ReadonlyArray<string>;
      readonly stdin?: string;
    }) => Effect.Effect<void, TangledCliError>;
  }
>()("@t3tools/source-control-tangled/server/TangledCli") {}

/**
 * The configuration `tangled` reads for the appview and the knot. The appview has a dedicated
 * environment variable; the knot is a global `--config` option. A blank field leaves it unset,
 * which lets `tangled` use its own config.toml.
 */
function environmentConfig(
  knot: string,
  appview: string,
): { readonly env: Record<string, string>; readonly args: ReadonlyArray<string> } {
  const env: Record<string, string> = {};
  const args: Array<string> = [];
  if (appview.trim().length > 0) env.TANGLED_APPVIEW = appview.trim();
  if (knot.trim().length > 0) args.push("--config", `repo.default-knot=${knot.trim()}`);
  return { args, env };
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
   * Runs `tangled` with the configured appview and knot, and fails on a non-zero exit. The exit
   * is read here rather than by the host, because `tangled` puts the reason it failed on stderr,
   * where the host's own failure detail does not carry it.
   */
  const invoke = Effect.fn("TangledCli.invoke")(function* (input: {
    readonly cwd: string;
    readonly args: ReadonlyArray<string>;
    readonly stdin?: string;
  }) {
    const { args: configArgs, env } = yield* environmentConfig_();
    const result = yield* process
      .run({
        operation: "TangledCli.execute",
        command: TANGLED_CLI,
        args: [...configArgs, ...input.args],
        cwd: input.cwd,
        ...(input.stdin === undefined ? {} : { stdin: input.stdin }),
        env,
        timeoutMs: DEFAULT_TIMEOUT_MS,
        maxOutputBytes: 2_000_000,
        allowNonZeroExit: true,
      })
      .pipe(Effect.mapError((cause: VcsError) => fromVcsError(input.cwd, cause)));
    if (result.exitCode !== 0) {
      const detail = tangledErrorMessage(result) ?? `tangled ${input.args[0] ?? ""} failed.`;
      const authentication =
        /invalid_grant|not authenticated|not logged in|session expired|OAuth permissions changed|signed out|revoked|deactivated|expired/iu.test(
          detail,
        );
      return yield* new TangledCliError({
        cwd: input.cwd,
        reason: authentication ? "authentication" : "failed",
        detail:
          authentication && !/auth login/iu.test(detail)
            ? `${detail} Run \`tangled auth login <handle>\` and retry.`
            : detail,
      });
    }
    return result.stdout;
  });

  const runJson: TangledCli["Service"]["runJson"] = (input) =>
    invoke({
      cwd: input.cwd,
      args: [...input.args, "-T", input.template ?? "json"],
      ...(input.stdin === undefined ? {} : { stdin: input.stdin }),
    }).pipe(
      Effect.flatMap((stdout) => {
        const decoded = decodeJsonResult(input.schema)(stdout);
        if (Result.isSuccess(decoded)) return Effect.succeed(decoded.success);
        return Effect.fail(
          new TangledCliError({
            cwd: input.cwd,
            reason: "invalid-response",
            detail: `tangled ${input.args[0] ?? ""} returned output this build does not read.`,
          }),
        );
      }),
    );

  const run: TangledCli["Service"]["run"] = (input) =>
    invoke({
      cwd: input.cwd,
      args: input.args,
      ...(input.stdin === undefined ? {} : { stdin: input.stdin }),
    }).pipe(Effect.asVoid);

  return TangledCli.of({ runJson, run });
});

export const layer = Layer.effect(TangledCli, make);
