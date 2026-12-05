/**
 * @everdoc/mcp — a spec-compliant Model Context Protocol server over Everdoc
 * snapshots and diffs. Channel-aware tools (search, get_entity, list_entities,
 * find_usages, get_flow, diff_channels, get_architecture, get_doc, get_hotspots, get_rules,
 * get_impact), `docs://` resources,
 * and stdio or stateless Streamable HTTP transports.
 */
export { createDirectoryDataSource, createRemoteDataSource, type ComparePair, type DataSource, type RemoteDataSourceOptions } from "./data-source.js";
export { createEverdocMcpServer, createMcpFetchHandler, startStdioMcpServer, MCP_SERVER_NAME, MCP_SERVER_VERSION, type EverdocMcpOptions, type McpFetchHandlerOptions } from "./server.js";
export { search, tokenize, findEntity, findFlow, hotspotsOf, rulesOf, impactOf, findImpactTarget, HOTSPOT_QUERY_SCOPES, type SearchResult, type SearchType, type HotspotQueryScope } from "./query.js";
export { describeMcpRequest, type McpRequestLabel } from "./telemetry.js";
