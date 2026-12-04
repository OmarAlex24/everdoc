import { makeEntityId, type Field, type McpPromptEntity, type McpResourceEntity, type McpToolEntity, type SourceRef, type TypeShape } from "@groundtruth/ir";
import { defineExtractor, getEntry, staticPattern, type ProgramView, type StaticValue } from "@groundtruth/sdk";
import { shapeContext } from "./schemas.js";
import { callAt, sinkData, str, text, toShape, type ShapeContext } from "./util.js";

const EFFECT_AI = ["@effect/ai", "effect/ai", "effect/unstable/ai"];
const MCP_SDK = ["@modelcontextprotocol/sdk"];

/** A zod raw shape (`{ a: z.string() }`) or a schema value, as a `TypeShape`. */
function inputShape(shapes: ShapeContext, program: ProgramView, value: StaticValue | undefined): TypeShape | undefined {
  if (!value) return undefined;
  const resolved = program.deref(value);
  if (resolved.kind === "object") {
    const fields: Field[] = resolved.entries.filter((item) => !item.key.startsWith("[")).map((item) => ({ name: item.key, type: toShape(shapes, item.value) }));
    return { kind: "object", fields };
  }
  return toShape(shapes, value);
}

/**
 * MCP tools, resources, and prompts from Effect AI (`Tool.make`, `Toolkit.make`)
 * and the official `@modelcontextprotocol/sdk` (`server.tool`, `registerTool`,
 * `registerResource`, `registerPrompt`, `server.resource`, `server.prompt`).
 */
export const mcpExtractor = defineExtractor({
  name: "mcp",
  version: "1",
  description: "MCP tools, resources, and prompts",
  sinks: [
    { id: "effect-tool", module: EFFECT_AI, callee: "Tool.make", fact: "mcp.tool", entity: "mcp-tool", args: [{ index: 0, role: "name" }, { index: 1, role: "options" }] },
    { id: "effect-toolkit", module: EFFECT_AI, callee: "Toolkit.make", fact: "mcp.toolkit", follow: false },
    { id: "sdk-tool", module: MCP_SDK, callee: "**.tool", fact: "mcp.sdk.tool", entity: "mcp-tool", args: [{ index: 0, role: "name" }], matchByName: false },
    { id: "sdk-register-tool", module: MCP_SDK, callee: "**.registerTool", fact: "mcp.sdk.register-tool", entity: "mcp-tool", args: [{ index: 0, role: "name" }, { index: 1, role: "options" }, { index: 2, role: "handler" }], matchByName: false },
    { id: "sdk-resource", module: MCP_SDK, callee: "**.resource", fact: "mcp.sdk.resource", entity: "mcp-resource", args: [{ index: 0, role: "name" }, { index: 1, role: "path" }], key: "name", matchByName: false },
    { id: "sdk-register-resource", module: MCP_SDK, callee: "**.registerResource", fact: "mcp.sdk.resource", entity: "mcp-resource", args: [{ index: 0, role: "name" }, { index: 1, role: "path" }, { index: 2, role: "options" }, { index: 3, role: "handler" }], key: "name", matchByName: false },
    { id: "sdk-prompt", module: MCP_SDK, callee: "**.prompt", fact: "mcp.sdk.prompt", entity: "mcp-prompt", args: [{ index: 0, role: "name" }], matchByName: false },
    { id: "sdk-register-prompt", module: MCP_SDK, callee: "**.registerPrompt", fact: "mcp.sdk.register-prompt", entity: "mcp-prompt", args: [{ index: 0, role: "name" }, { index: 1, role: "options" }, { index: 2, role: "handler" }], matchByName: false },
  ],
  link(ctx) {
    const program = ctx.program;
    if (!program) return;
    const shapes = shapeContext(program);
    const addTool = (name: string, source: SourceRef, workspace: string | undefined, framework: string, options: { description?: string; input?: TypeShape; output?: TypeShape; handler?: StaticValue }) => {
      const id = makeEntityId("mcp-tool", name);
      const entity: McpToolEntity = { id, kind: "mcp-tool", name, source, attributes: { framework } };
      if (workspace) entity.workspace = workspace;
      if (options.description) entity.description = options.description;
      if (options.input) entity.input = options.input;
      if (options.output) entity.output = options.output;
      ctx.addEntity(entity);
      ctx.addLink({ entity: id, role: "define", source, ...(options.handler ? { handler: options.handler } : {}) });
    };

    for (const fact of ctx.facts.query({ type: "mcp.tool" })) {
      if (!fact.key) continue;
      const options = program.deref(sinkData(fact).args.options ?? { kind: "unknown" });
      const parameters = getEntry(options, "parameters");
      const success = getEntry(options, "success");
      const info: { description?: string; input?: TypeShape; output?: TypeShape } = {};
      const description = text(getEntry(options, "description"));
      if (description) info.description = description;
      const input = inputShape(shapes, program, parameters);
      if (input) info.input = input;
      if (success) info.output = toShape(shapes, success);
      addTool(fact.key, fact.source, fact.workspace, "effect-ai", info);
    }

    for (const fact of ctx.facts.query({ type: "mcp.sdk.tool" })) {
      if (!fact.key) continue;
      const site = callAt(program, fact.source);
      const args = site?.args ?? [];
      // server.tool(name, description?, paramsSchema?, annotations?, handler)
      const info: { description?: string; input?: TypeShape; handler?: StaticValue } = {};
      let index = 1;
      const description = text(args[index]);
      if (description !== undefined) {
        info.description = description;
        index++;
      }
      const schema = args[index] ? program.deref(args[index] as StaticValue) : undefined;
      if (schema && schema.kind === "object") {
        const input = inputShape(shapes, program, schema);
        if (input) info.input = input;
      }
      const handler = [...args].reverse().find((arg) => program.deref(arg).kind === "function");
      if (handler) info.handler = handler;
      addTool(fact.key, fact.source, fact.workspace, "mcp-sdk", info);
    }

    for (const fact of ctx.facts.query({ type: "mcp.sdk.register-tool" })) {
      if (!fact.key) continue;
      const data = sinkData(fact);
      const options = program.deref(data.args.options ?? { kind: "unknown" });
      const info: { description?: string; input?: TypeShape; output?: TypeShape; handler?: StaticValue } = {};
      const description = text(getEntry(options, "description"));
      if (description) info.description = description;
      const input = inputShape(shapes, program, getEntry(options, "inputSchema"));
      if (input) info.input = input;
      const output = inputShape(shapes, program, getEntry(options, "outputSchema"));
      if (output) info.output = output;
      if (data.args.handler) info.handler = data.args.handler;
      addTool(fact.key, fact.source, fact.workspace, "mcp-sdk", info);
    }

    for (const fact of ctx.facts.query({ type: "mcp.sdk.resource" })) {
      if (!fact.key) continue;
      const data = sinkData(fact);
      const uriValue = program.deref(data.args.path ?? { kind: "unknown" });
      const uri = staticPattern(uriValue) ?? str(getEntry(uriValue, "uriTemplate")) ?? (uriValue.kind === "call" ? staticPattern(uriValue.args[0]) : undefined) ?? fact.key;
      const id = makeEntityId("mcp-resource", uri);
      const entity: McpResourceEntity = { id, kind: "mcp-resource", name: fact.key, uri, source: fact.source, attributes: { framework: "mcp-sdk" } };
      if (fact.workspace) entity.workspace = fact.workspace;
      const options = program.deref(data.args.options ?? { kind: "unknown" });
      const description = text(getEntry(options, "description"));
      if (description) entity.description = description;
      const mimeType = str(getEntry(options, "mimeType"));
      if (mimeType) entity.mimeType = mimeType;
      ctx.addEntity(entity);
      ctx.addLink({ entity: id, role: "define", source: fact.source, ...(data.args.handler ? { handler: data.args.handler } : {}) });
    }

    const addPrompt = (name: string, source: SourceRef, workspace: string | undefined, args: Field[], description?: string, handler?: StaticValue) => {
      const id = makeEntityId("mcp-prompt", name);
      const entity: McpPromptEntity = { id, kind: "mcp-prompt", name, source, args, attributes: { framework: "mcp-sdk" } };
      if (workspace) entity.workspace = workspace;
      if (description) entity.description = description;
      ctx.addEntity(entity);
      ctx.addLink({ entity: id, role: "define", source, ...(handler ? { handler } : {}) });
    };
    const fieldsOf = (value: StaticValue | undefined): Field[] => {
      const shape = inputShape(shapes, program, value);
      return shape?.kind === "object" ? shape.fields : [];
    };
    for (const fact of ctx.facts.query({ type: "mcp.sdk.prompt" })) {
      if (!fact.key) continue;
      const site = callAt(program, fact.source);
      const args = site?.args ?? [];
      const description = text(args[1]);
      const schema = args.slice(1).find((arg) => program.deref(arg).kind === "object");
      const handler = [...args].reverse().find((arg) => program.deref(arg).kind === "function");
      addPrompt(fact.key, fact.source, fact.workspace, fieldsOf(schema), description, handler);
    }
    for (const fact of ctx.facts.query({ type: "mcp.sdk.register-prompt" })) {
      if (!fact.key) continue;
      const data = sinkData(fact);
      const options = program.deref(data.args.options ?? { kind: "unknown" });
      addPrompt(fact.key, fact.source, fact.workspace, fieldsOf(getEntry(options, "argsSchema")), text(getEntry(options, "description")), data.args.handler);
    }
  },
});
