import {
  SourceControlProviderError,
  SourceControlProviderKind,
  type SourceControlRepositoryCloneUrls,
} from "@t3tools/contracts/sourceControl";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as DateTime from "effect/DateTime";
import { decodeJsonResult } from "@t3tools/shared/schemaJson";
import {
  firstSafeAuthLine,
  providerAuth,
  type SourceControlAuthProbeInput,
  type SourceControlCliDiscoverySpec,
} from "@t3tools/source-control-core/server/discovery";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";

import * as TangledClient from "../shared/definition.ts";
import {
  parseGitRemoteHost,
  unknownRemoteProvider,
} from "@t3tools/source-control-core/shared/definition";
import * as TangledPullRequestProvider from "./TangledPullRequestProvider.ts";
import { isTangledRepositoryDid } from "./tangledPulls.ts";
import {
  activeTangledLogin,
  isTangledCliError,
  TangledAuthStatusSchema,
  TangledCli,
  TangledRepositorySchema,
  TANGLED_CLI,
} from "./TangledCli.ts";

export const KIND = SourceControlProviderKind.make("tangled");

/** `tangled auth status -T json` lists the signed-in accounts. */
export function parseAuth(input: SourceControlAuthProbeInput) {
  const decoded = decodeJsonResult(TangledAuthStatusSchema)(input.stdout);
  if (decoded._tag === "Success") {
    const login = activeTangledLogin(decoded.success);
    if (login !== undefined && login.valid && login.status !== "expired") {
      return providerAuth({
        status: "authenticated",
        account: login.handle ?? login.did,
        host: "tangled.org",
      });
    }
    return providerAuth({
      status: "unauthenticated",
      host: "tangled.org",
      detail: "Run `tangled auth login <handle>` to sign the Tangled CLI in.",
    });
  }
  const output = `${input.stderr}\n${input.stdout}`;
  if (/not logged in|no accounts|tangled auth login/iu.test(output)) {
    return providerAuth({
      status: "unauthenticated",
      host: "tangled.org",
      detail: firstSafeAuthLine(output) ?? "Run `tangled auth login <handle>` to sign in.",
    });
  }
  return providerAuth({
    status: "unknown",
    host: "tangled.org",
    detail: firstSafeAuthLine(output) ?? "`tangled auth status` could not be read.",
  });
}

export const discovery = {
  type: "cli",
  kind: KIND,
  label: "Tangled",
  executable: TANGLED_CLI,
  versionArgs: ["--version"],
  authArgs: ["auth", "status", "-T", "json"],
  remoteRefinementArgs: ({ remoteUrl }) => ["repo", "view", "-R", remoteUrl, "-T", "name"],
  parseAuth,
  probeTimeoutMs: 15_000,
  refineUnknownRemote: ({ auth }) => {
    if (Number(auth.exitCode) === 0 && auth.stdout.trim().length > 0) {
      return { kind: KIND, name: "Tangled", baseUrl: "https://tangled.org" };
    }
    const output = `${auth.stderr}\n${auth.stdout}`;
    // A missing repository whose owner resolved to a Tangled DID still proves the host is
    // Tangled. The negative refinement result is cached for the whole host, so treating this as
    // "not Tangled" would hide every other repository on that knot for an hour.
    if (/Repository .+ was not found/iu.test(output)) {
      return { kind: KIND, name: "Tangled", baseUrl: "https://tangled.org" };
    }
    // Only an explicit "not a Tangled repository" settles a negative answer. Other failures
    // (network, sign-in, server errors) must be retried instead of cached as "not Tangled".
    return /not a tangled repository/iu.test(output) ? null : undefined;
  },
  installHint:
    "Install the Tangled CLI (`tangled`) from https://tangled.org/tangled.org/core and run `tangled auth login <handle>`.",
} satisfies SourceControlCliDiscoverySpec;

/** Clone URLs, which `tangled` never returns and every remote form is derivable from. */
function cloneUrls(repository: string): SourceControlRepositoryCloneUrls {
  return {
    nameWithOwner: repository,
    url: TangledClient.repositoryCloneUrl(repository),
    sshUrl: TangledClient.repositorySshUrl(repository),
  };
}

/**
 * The path below a remote's host. The shared reader needs at least one `/` between segments,
 * which a repository DID does not have, so a single-segment remote is read here instead.
 */
function repositoryPathFromTangledRemote(url: string): string | null {
  const shared = SourceControlProvider.repositoryPathFromRemoteUrl(url);
  if (shared !== null) return shared;
  const single =
    /^(?:[^@/\s]+@[^:/\s]+:|(?:ssh|https?|git):\/\/[^/]+\/)([^/\s]+?)(?:\.git)?\/?$/iu.exec(
      url.trim(),
    );
  return single?.[1] ?? null;
}

/** Reads `ref: refs/heads/<branch>\tHEAD` out of `git ls-remote --symref`. */
export function defaultBranchFromSymref(stdout: string): string | null {
  const match = /^ref:\s+refs\/heads\/(\S+)\s+HEAD$/mu.exec(stdout);
  return match?.[1] ?? null;
}

// Tangled pull requests cannot be looked up or checked out from a number here.
function unsupported(operation: string, cwd: string) {
  return Effect.fail(
    new SourceControlProviderError({
      provider: KIND,
      operation,
      cwd,
      detail:
        "Tangled pull requests cannot be looked up or checked out here by number. Open the pull request on tangled.org instead.",
    }),
  );
}

/**
 * Whether `tangled repo create` honoured the owner asked for. `tangled` has no way to create a
 * repository under another account, so a name like `someone-else/repo` is created under the
 * signed-in one. Compare handles and pairs of DIDs directly. A mixed DID/handle pair cannot
 * establish a mismatch without resolving the handle.
 */
export function createsUnderOwner(input: {
  readonly requested: string;
  readonly created: string | undefined;
}): boolean {
  const requested = input.requested.trim();
  const created = input.created?.trim();
  if (requested.length === 0 || created === undefined || created.length === 0) return true;
  if (requested.startsWith("did:") && created.startsWith("did:")) return requested === created;
  return requested.startsWith("did:") || created.startsWith("did:") || requested === created;
}

/**
 * The address a caller typed or pasted: `handle/repo`, a repository DID, or a URL naming one,
 * since the clone picker accepts whatever is pasted into it.
 */
function repositoryAddress(repository: string): string | null {
  const trimmed = repository
    .trim()
    .replace(/\.git$/iu, "")
    .replace(/\/+$/u, "");
  if (trimmed.length === 0) return null;
  const isRemote =
    /^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed) || /^[^@/\s]+@[^:/\s]+:/u.test(trimmed);
  return isRemote ? repositoryPathFromTangledRemote(trimmed) : trimmed;
}

function withTangledHost(identity: RepositoryIdentity): RepositoryIdentity {
  const slash = identity.canonicalKey.indexOf("/");
  const repositoryPath = slash < 0 ? "" : identity.canonicalKey.slice(slash + 1);
  if (repositoryPath.length === 0) {
    return identity.provider === KIND ? identity : { ...identity, provider: KIND };
  }
  const canonicalKey = `tangled.org/${repositoryPath}`;
  return identity.provider === KIND && identity.canonicalKey === canonicalKey
    ? identity
    : { ...identity, provider: KIND, canonicalKey };
}

const refineRepositoryIdentity: NonNullable<
  SourceControlProvider.SourceControlProvider["Service"]["refineRepositoryIdentity"]
> = Effect.fn("TangledSourceControlProvider.refineRepositoryIdentity")(function* ({
  identity,
  resolveContext,
}) {
  if (!identity.rootPath) return identity;
  if (identity.provider === KIND) return withTangledHost(identity);
  if (identity.provider !== undefined && identity.provider !== "unknown") return identity;
  const remote = parseGitRemoteHost(identity.locator.remoteUrl);
  if (remote === null) return identity;
  const context = yield* resolveContext({
    cwd: identity.rootPath,
    context: {
      provider: unknownRemoteProvider(remote),
      remoteName: identity.locator.remoteName,
      remoteUrl: identity.locator.remoteUrl,
    },
  });
  return context?.provider.kind === KIND ? withTangledHost(identity) : identity;
});

export const make = Effect.gen(function* () {
  const cli = yield* TangledCli;
  const fileSystem = yield* FileSystem.FileSystem;
  const { git } = yield* SourceControlHost.SourceControlHost;
  const pullRequests = yield* TangledPullRequestProvider.make;

  const fail = (operation: string, cwd: string, cause: unknown) =>
    new SourceControlProviderError({
      provider: KIND,
      operation,
      cwd,
      ...(isTangledCliError(cause) ? { command: TANGLED_CLI } : {}),
      detail: isTangledCliError(cause) ? cause.detail : "Tangled operation failed.",
      cause,
    });

  const notNamed = (operation: string, cwd: string, detail: string) =>
    new SourceControlProviderError({ provider: KIND, operation, cwd, detail });

  /**
   * The address a call targets. A caller that already knows the repository passes it by name and
   * may pass no checkout at all — the clone picker types `handle/repo` — so the name comes first
   * and the checkout's remote is only a fallback.
   */
  const repositoryFrom = Effect.fn("TangledSourceControlProvider.repositoryFrom")(
    function* (input: {
      readonly cwd: string;
      readonly repository?: string | undefined;
      readonly context?: SourceControlProvider.SourceControlProviderContext | undefined;
    }) {
      const valid = (address: string | null): address is string =>
        address !== null && (isTangledRepositoryDid(address) || address.split("/").length === 2);
      const named = input.repository === undefined ? null : repositoryAddress(input.repository);
      const contextAddress =
        named ?? repositoryPathFromTangledRemote(input.context?.remoteUrl ?? "");
      if (valid(contextAddress)) return contextAddress;
      const originUrl = yield* git
        .readConfigValue(input.cwd, "remote.origin.url")
        .pipe(Effect.orElseSucceed(() => null));
      const originAddress = originUrl === null ? null : repositoryPathFromTangledRemote(originUrl);
      if (valid(originAddress)) return originAddress;
      const outer = yield* git.remotes(input.cwd).pipe(Effect.orElseSucceed(() => null));
      if (outer !== null) {
        const listed = yield* outer.pipe(Effect.orElseSucceed(() => null));
        if (listed !== null) {
          const ordered = [...listed.remotes].sort((a, b) => {
            if (a.name === "origin") return -1;
            if (b.name === "origin") return 1;
            return Number(b.isPrimary) - Number(a.isPrimary);
          });
          for (const remote of ordered) {
            const address = repositoryPathFromTangledRemote(remote.url);
            if (valid(address)) return address;
          }
        }
      }
      return yield* notNamed(
        "resolveRepository",
        input.cwd,
        "Tangled addresses a repository as handle/repo or by its repository DID, which is what this project must name.",
      );
    },
  );

  return SourceControlProvider.SourceControlProvider.of({
    kind: KIND,
    refineRepositoryIdentity,
    resolveRemoteWebHost: Effect.fn("TangledSourceControlProvider.resolveRemoteWebHost")(
      ({ context }) =>
        Effect.succeed(
          context.provider.kind === KIND ? (context.requestedHost ?? "tangled.org") : null,
        ),
    ),
    repositoryNameFromRemoteUrl: (url) => repositoryPathFromTangledRemote(url),
    publishHost: Effect.fn("TangledSourceControlProvider.publishHost")(() =>
      Effect.succeed("tangled.org"),
    ),

    getRepositoryCloneUrls: Effect.fn("TangledSourceControlProvider.getRepositoryCloneUrls")(
      function* (input) {
        const repository = yield* repositoryFrom({
          cwd: input.cwd,
          repository: input.repository,
          context: input.context,
        });
        // A typed handle is confirmed before its URLs are handed back; a DID is what git
        // already holds as a working remote and is taken as it stands.
        if (!isTangledRepositoryDid(repository)) {
          yield* cli
            .runJson({
              cwd: input.cwd,
              args: ["repo", "view", "-R", repository],
              schema: TangledRepositorySchema,
            })
            .pipe(Effect.mapError((cause) => fail("getRepositoryCloneUrls", input.cwd, cause)));
        }
        return cloneUrls(repository);
      },
    ),

    createRepository: Effect.fn("TangledSourceControlProvider.createRepository")(function* (input) {
      const segments = input.repository.split("/");
      const [owner, name] = segments;
      if (segments.length !== 2 || !owner || !name) {
        return yield* notNamed(
          "createRepository",
          input.cwd,
          "Name a Tangled repository as handle/repo.",
        );
      }
      if (input.visibility === "private") {
        return yield* notNamed(
          "createRepository",
          input.cwd,
          "Tangled has no private repositories.",
        );
      }
      const logins = yield* cli
        .runJson({
          cwd: input.cwd,
          args: ["auth", "status"],
          schema: TangledAuthStatusSchema,
        })
        .pipe(Effect.mapError((cause) => fail("createRepository", input.cwd, cause)));
      const account = activeTangledLogin(logins);
      if (
        account === undefined ||
        !account.valid ||
        account.status === "expired" ||
        (owner !== account.handle && owner !== account.did)
      ) {
        return yield* notNamed(
          "createRepository",
          input.cwd,
          `Cannot confirm Tangled is signed in as ${owner} (reported account: ${account?.handle ?? account?.did ?? "unknown"}). Run \`tangled auth login ${owner}\` and retry.`,
        );
      }
      // Tangled has no private repositories, so `visibility` is not something `tangled` can be
      // asked for; a knot may still refuse the name, which surfaces as this operation's error.
      yield* cli
        .runJson({
          cwd: input.cwd,
          args: ["repo", "create", name],
          schema: TangledRepositorySchema,
        })
        .pipe(Effect.mapError((cause) => fail("createRepository", input.cwd, cause)));
      return cloneUrls(input.repository);
    }),

    getDefaultBranch: Effect.fn("TangledSourceControlProvider.getDefaultBranch")(function* (input) {
      yield* repositoryFrom({ cwd: input.cwd, context: input.context });
      const remoteName =
        input.context?.remoteName ??
        (yield* git.resolvePrimaryRemoteName(input.cwd).pipe(Effect.orElseSucceed(() => "origin")));
      // `tangled repo view` reports a default branch, but git's own symref is the source of truth
      // for the checkout's remote.
      const listing = yield* git
        .execute({
          operation: "TangledSourceControlProvider.getDefaultBranch",
          cwd: input.cwd,
          args: ["ls-remote", "--symref", remoteName, "HEAD"],
        })
        .pipe(Effect.mapError((cause) => fail("getDefaultBranch", input.cwd, cause)));
      return defaultBranchFromSymref(listing.stdout);
    }),

    listChangeRequests: Effect.fn("TangledSourceControlProvider.listChangeRequests")(
      function* (input) {
        const repository = yield* repositoryFrom(input);
        const page = yield* pullRequests
          .listChangeRequests({
            cwd: input.cwd,
            repository,
            host: "tangled.org",
            state: input.state,
            involvement: "all",
            viewer: "",
            limit: Number.MAX_SAFE_INTEGER,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new SourceControlProviderError({
                  provider: KIND,
                  operation: "listChangeRequests",
                  cwd: input.cwd,
                  detail: cause.detail,
                  cause,
                }),
            ),
          );
        // Filter before limiting: an older PR on another branch must not hide this branch's PR.
        return page.items
          .filter((pull) => pull.headBranch === SourceControlProvider.sourceBranch(input))
          .toSorted((a, b) => b.number - a.number)
          .slice(0, input.limit)
          .map((pull) => ({
            provider: KIND,
            number: pull.number,
            title: pull.title,
            url: pull.url,
            headRefName: pull.headBranch,
            baseRefName: pull.baseBranch,
            state: pull.state,
            ...(pull.closedAt === undefined ? {} : { closedAt: pull.closedAt }),
            ...(pull.mergedAt === undefined ? {} : { mergedAt: pull.mergedAt }),
            updatedAt: DateTime.make(pull.updatedAt),
          }));
      },
    ),

    createChangeRequest: Effect.fn("TangledSourceControlProvider.createChangeRequest")(
      function* (input) {
        const source = SourceControlProvider.sourceControlRefFromInput(input);
        const headBranch = SourceControlProvider.sourceBranch(input);
        // The target is named or is the checkout's remote; a fork's source never stands in for it.
        const address = yield* repositoryFrom({
          cwd: input.cwd,
          repository: input.target?.repository,
          context: input.context,
        });

        // An `owner:branch` selector names a fork's owner but not its repository.
        const sourceRepository = source?.repository;
        const sourceOwner = sourceRepository === undefined ? source?.owner : undefined;
        if (
          sourceOwner !== undefined &&
          (isTangledRepositoryDid(address) || sourceOwner !== address.split("/")[0])
        ) {
          return yield* notNamed(
            "createChangeRequest",
            input.cwd,
            `${headBranch} is on ${sourceOwner}'s fork. Push the branch to ${address} or open the pull request on tangled.org.`,
          );
        }
        if (sourceRepository !== undefined && sourceRepository !== address) {
          return yield* notNamed(
            "createChangeRequest",
            input.cwd,
            `The tangled CLI cannot name a fork's source repository (${sourceRepository}); it creates a pull request from ${address}.`,
          );
        }

        const body = yield* fileSystem.readFileString(input.bodyFile).pipe(
          Effect.mapError(
            (cause) =>
              new SourceControlProviderError({
                provider: KIND,
                operation: "createChangeRequest",
                cwd: input.cwd,
                detail: `Could not read pull request body file ${input.bodyFile}.`,
                cause,
              }),
          ),
        );

        // The body is passed on stdin, so it never appears in argv or on disk.
        const args = [
          "pull",
          "create",
          "--title",
          input.title,
          "--body",
          "-",
          "--from",
          headBranch,
          "--to",
          input.baseRefName,
        ];
        // `-R` takes `handle/repo`; a repository DID is only ever resolved from the checkout.
        if (!isTangledRepositoryDid(address)) args.push("-R", address);
        yield* cli
          .run({ cwd: input.cwd, args, stdin: body })
          .pipe(Effect.mapError((cause) => fail("createChangeRequest", input.cwd, cause)));
      },
    ),

    getChangeRequest: Effect.fn("TangledSourceControlProvider.getChangeRequest")((input) =>
      unsupported("getChangeRequest", input.cwd),
    ),
    checkoutChangeRequest: Effect.fn("TangledSourceControlProvider.checkoutChangeRequest")(
      (input) => unsupported("checkoutChangeRequest", input.cwd),
    ),
  });
});
