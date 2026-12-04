/**
 * @groundtruth/extractors-js — generic, dependency-auto-detected extractor packs
 * for JavaScript/TypeScript repositories. Every pack is driven by standard
 * library APIs and conventions; none is specific to a single project.
 */
import type { Extractor } from "@groundtruth/sdk";
import { cliExtractor } from "./cli.js";
import { envExtractor } from "./env.js";
import { eventsExtractor } from "./events.js";
import { httpExtractor } from "./http.js";
import { ipcExtractor } from "./ipc.js";
import { mcpExtractor } from "./mcp.js";
import { routesExtractor } from "./routes.js";
import { rpcExtractor } from "./rpc.js";
import { schemasExtractor } from "./schemas.js";
import { workspacesExtractor } from "./workspaces.js";

export { cliExtractor, envExtractor, eventsExtractor, httpExtractor, ipcExtractor, mcpExtractor, routesExtractor, rpcExtractor, schemasExtractor, workspacesExtractor };
export { schemaIndex, shapeContext, isDiscriminatedUnion } from "./schemas.js";
export { toShape, fieldInfo, type ShapeContext } from "./util.js";

/** Every built-in JS/TS extractor pack, in execution order. */
export const jsExtractors: readonly Extractor[] = [
  workspacesExtractor,
  schemasExtractor,
  cliExtractor,
  envExtractor,
  rpcExtractor,
  httpExtractor,
  ipcExtractor,
  mcpExtractor,
  routesExtractor,
  eventsExtractor,
];
