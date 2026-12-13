#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ConfigStore, loadConfig } from "./config.js";
import { createMinekuaiMcpServer } from "./server.js";

async function main(): Promise<void> {
  const initialConfig = loadConfig(process.argv.slice(2), process.env, process.cwd());
  const configStore = new ConfigStore(initialConfig);
  const snapshot = configStore.getPublicSnapshot();

  if (!snapshot.apiKeyConfigured) {
    console.error(
      "[minekuai-mcp] Warning: API key is not configured. Set MINEKUAI_API_KEY, pass --api-key, provide config.json, or call set_config at runtime."
    );
  }

  const modeSummary = snapshot.defaultServerId
    ? `defaultServerId=${snapshot.defaultServerId}`
    : "mode=multi-instance";

  console.error(
    `[minekuai-mcp] Starting stdio MCP server (baseUrl=${snapshot.baseUrl}, ${modeSummary}, apiKey=${snapshot.apiKeyMasked ?? "unset"})`
  );

  const server = createMinekuaiMcpServer(configStore);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  const message = err instanceof Error ? err.stack || err.message : String(err);
  console.error(`[minekuai-mcp] Fatal startup error: ${message}`);
  process.exit(1);
});
