import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
/**
 * The Tangled driver: repository operations and pull requests through the `tangled` CLI, and default
 * branches through git. Pull requests can be listed, viewed with diffs and comments, created, edited,
 * commented on, merged, closed, and reopened.
 *
 * @module source-control-tangled/server/driver
 */
import {
  defineSourceControlDriver,
  withOwnServices,
} from "@t3tools/source-control-core/server/driver";
import * as Effect from "effect/Effect";

import { definition } from "../shared/definition.ts";
import * as TangledCli from "./TangledCli.ts";

import * as TangledIssueTracker from "./TangledIssueTracker.ts";
import * as TangledPullRequestProvider from "./TangledPullRequestProvider.ts";
import * as TangledSourceControlProvider from "./TangledSourceControlProvider.ts";

export const driver = defineSourceControlDriver({
  kind: SourceControlProviderKind.make("tangled"),
  definition,
  make: withOwnServices(
    Effect.all({
      sourceControl: TangledSourceControlProvider.make,
      discovery: Effect.succeed(TangledSourceControlProvider.discovery),
      pullRequests: TangledPullRequestProvider.make,
      issues: TangledIssueTracker.make,
    }),
    TangledCli.layer,
  ),
});
