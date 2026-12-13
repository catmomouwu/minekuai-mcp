import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import {
  DEFAULT_BASE_URL,
  DEFAULT_TIMEOUT_MS,
  ConfigStore,
  loadConfig,
  maskApiKey,
  validateServerId,
} from "../dist/config.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");

test("maskApiKey masks sensitive key segments", () => {
  assert.equal(maskApiKey(undefined), null);
  assert.equal(maskApiKey(""), null);
  assert.equal(maskApiKey("short"), "****");
  assert.equal(maskApiKey("mkc_test_secret_9876"), "mkc_****9876");
  assert.equal(maskApiKey("abcd12345678wxyz"), "abcd****wxyz");
});

test("validateServerId accepts valid IDs and rejects traversal or empty IDs", () => {
  assert.equal(validateServerId(" a1b2c3d4 "), "a1b2c3d4");
  assert.equal(validateServerId("srv_01-prod"), "srv_01-prod");
  assert.throws(() => validateServerId(""), /Invalid server_id/);
  assert.throws(() => validateServerId("../etc"), /Invalid server_id/);
  assert.throws(() => validateServerId("id with space"), /Invalid server_id/);
});

test("loadConfig applies precedence: CLI > env > config file > defaults", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "minekuai-mcp-cfg-"));
  try {
    const configPath = path.join(tmpDir, "custom.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        apiKey: "mkc_from_file_1111",
        defaultServerId: "file1234",
        baseUrl: "https://file.example.com/api/",
        timeoutMs: 12000,
      }),
      "utf8"
    );

    // File + defaults
    const fromFile = loadConfig(["--config", configPath], {}, tmpDir);
    assert.equal(fromFile.apiKey, "mkc_from_file_1111");
    assert.equal(fromFile.serverId, "file1234");
    assert.equal(fromFile.baseUrl, "https://file.example.com/api");
    assert.equal(fromFile.timeoutMs, 12000);

    // Env overrides file
    const fromEnv = loadConfig(
      [`--config=${configPath}`],
      {
        MINEKUAI_API_KEY: "mkc_from_env_2222",
        MINEKUAI_SERVER_ID: "env56789",
        MINEKUAI_TIMEOUT_MS: "15000",
      },
      tmpDir
    );
    assert.equal(fromEnv.apiKey, "mkc_from_env_2222");
    assert.equal(fromEnv.serverId, "env56789");
    assert.equal(fromEnv.baseUrl, "https://file.example.com/api");
    assert.equal(fromEnv.timeoutMs, 15000);

    // CLI overrides env & file
    const fromCli = loadConfig(
      [
        "--config",
        configPath,
        "--api-key",
        "mkc_from_cli_3333",
        "--server-id=cli99999",
        "--base-url",
        "https://cli.example.com/v1/",
        "--timeout",
        "9000",
      ],
      {
        MINEKUAI_API_KEY: "mkc_from_env_2222",
        MINEKUAI_SERVER_ID: "env56789",
      },
      tmpDir
    );
    assert.equal(fromCli.apiKey, "mkc_from_cli_3333");
    assert.equal(fromCli.serverId, "cli99999");
    assert.equal(fromCli.baseUrl, "https://cli.example.com/v1");
    assert.equal(fromCli.timeoutMs, 9000);

    // Defaults when nothing provided
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "minekuai-mcp-empty-"));
    try {
      const defaults = loadConfig([], {}, emptyDir);
      assert.equal(defaults.apiKey, undefined);
      assert.equal(defaults.serverId, undefined);
      assert.equal(defaults.baseUrl, DEFAULT_BASE_URL);
      assert.equal(defaults.timeoutMs, DEFAULT_TIMEOUT_MS);
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }

    // Explicit missing --config throws
    assert.throws(
      () => loadConfig(["--config", path.join(tmpDir, "missing.json")], {}, tmpDir),
      /Config file not found/
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ConfigStore updates and masks snapshot safely", () => {
  const store = new ConfigStore({
    baseUrl: DEFAULT_BASE_URL,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  });

  assert.equal(store.getPublicSnapshot().apiKeyConfigured, false);
  assert.equal(store.getPublicSnapshot().apiKeyMasked, null);
  assert.equal(store.getPublicSnapshot().defaultServerId, null);

  store.update({
    apiKey: "mkc_runtime_key_4321",
    serverId: "rt123456",
  });
  const snap = store.getPublicSnapshot();
  assert.equal(snap.apiKeyConfigured, true);
  assert.equal(snap.apiKeyMasked, "mkc_****4321");
  assert.equal(snap.defaultServerId, "rt123456");

  // Empty string clears serverId
  store.update({ serverId: "" });
  assert.equal(store.getPublicSnapshot().defaultServerId, null);
});

test("MCP server stdio E2E covers all 15 tools, safety guards, config overrides, and error codes", async () => {
  const recordedRequests = [];
  let nextForcedError = null;

  const mockServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const parsedBody = rawBody ? JSON.parse(rawBody) : undefined;
    const url = new URL(req.url, "http://127.0.0.1");

    recordedRequests.push({
      method: req.method,
      pathname: url.pathname,
      searchParams: Object.fromEntries(url.searchParams.entries()),
      authorization: req.headers.authorization,
      body: parsedBody,
    });

    if (nextForcedError) {
      const { status, error } = nextForcedError;
      nextForcedError = null;
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error }));
      return;
    }

    if (req.method === "GET" && url.pathname === "/servers") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: [{ attributes: { identifier: "a1b2c3d4", name: "Survival" } }],
        })
      );
      return;
    }

    if (
      req.method === "GET" &&
      url.pathname.startsWith("/servers/") &&
      url.pathname.endsWith("/files/contents")
    ) {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("motd=Welcome to Minekuai\nmax-players=20\n");
      return;
    }

    if (req.method === "GET" && /^\/servers\/[^/]+$/.test(url.pathname)) {
      const id = url.pathname.split("/")[2];
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          identifier: id,
          stats: { attributes: { current_state: "running" } },
        })
      );
      return;
    }

    if (req.method === "GET" && url.pathname.endsWith("/startup")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          variables: [{ env_variable: "MAX_PLAYERS", server_value: "20" }],
        })
      );
      return;
    }

    if (req.method === "GET" && url.pathname.endsWith("/allowed-games")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ games: ["minecraft", "terraria"] }));
      return;
    }

    if (req.method === "POST" || req.method === "PUT") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: true }));
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });

  await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  const address = mockServer.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      path.join(projectRoot, "dist", "index.js"),
      "--api-key",
      "mkc_test_secret_9876",
      "--server-id",
      "a1b2c3d4",
      "--base-url",
      baseUrl,
    ],
    stderr: "pipe",
  });

  const client = new Client(
    { name: "minekuai-test-client", version: "1.0.0" },
    { capabilities: {} }
  );

  try {
    await client.connect(transport);

    // 1. Verify all 15 tools are exposed
    const listResult = await client.listTools();
    const toolNames = listResult.tools.map((t) => t.name).sort();
    assert.deepEqual(toolNames, [
      "batch_power_signal",
      "batch_send_command",
      "get_all_servers_status",
      "get_config",
      "get_server",
      "get_startup_variables",
      "list_allowed_games",
      "list_servers",
      "read_file_contents",
      "send_command",
      "send_power_signal",
      "set_config",
      "switch_game",
      "switch_modpack",
      "update_startup_variable",
    ]);

    // 2. list_servers
    const serversRes = await client.callTool({
      name: "list_servers",
      arguments: { page: 2, per_page: 10 },
    });
    assert.equal(serversRes.isError, undefined);
    assert.equal(recordedRequests.at(-1).method, "GET");
    assert.equal(recordedRequests.at(-1).pathname, "/servers");
    assert.deepEqual(recordedRequests.at(-1).searchParams, {
      page: "2",
      per_page: "10",
    });
    assert.equal(
      recordedRequests.at(-1).authorization,
      "Bearer mkc_test_secret_9876"
    );

    // 3. get_server (default server_id, then override)
    const getDefaultRes = await client.callTool({
      name: "get_server",
      arguments: {},
    });
    assert.equal(recordedRequests.at(-1).pathname, "/servers/a1b2c3d4");
    assert.match(getDefaultRes.content[0].text, /"identifier": "a1b2c3d4"/);

    await client.callTool({
      name: "get_server",
      arguments: { server_id: "zzzz9999" },
    });
    assert.equal(recordedRequests.at(-1).pathname, "/servers/zzzz9999");

    // 4. send_power_signal
    await client.callTool({
      name: "send_power_signal",
      arguments: { signal: "start" },
    });
    assert.equal(recordedRequests.at(-1).method, "POST");
    assert.equal(recordedRequests.at(-1).pathname, "/servers/a1b2c3d4/power");
    assert.deepEqual(recordedRequests.at(-1).body, { signal: "start" });

    // 5. send_command
    await client.callTool({
      name: "send_command",
      arguments: { command: "say hello" },
    });
    assert.equal(recordedRequests.at(-1).method, "POST");
    assert.equal(recordedRequests.at(-1).pathname, "/servers/a1b2c3d4/command");
    assert.deepEqual(recordedRequests.at(-1).body, { command: "say hello" });

    // 6. get_startup_variables
    const startupRes = await client.callTool({
      name: "get_startup_variables",
      arguments: {},
    });
    assert.equal(recordedRequests.at(-1).method, "GET");
    assert.equal(recordedRequests.at(-1).pathname, "/servers/a1b2c3d4/startup");
    assert.match(startupRes.content[0].text, /MAX_PLAYERS/);

    // 7. update_startup_variable
    await client.callTool({
      name: "update_startup_variable",
      arguments: { key: "MAX_PLAYERS", value: "30" },
    });
    assert.equal(recordedRequests.at(-1).method, "PUT");
    assert.equal(
      recordedRequests.at(-1).pathname,
      "/servers/a1b2c3d4/startup/variable"
    );
    assert.deepEqual(recordedRequests.at(-1).body, {
      key: "MAX_PLAYERS",
      value: "30",
    });

    // 8. list_allowed_games
    const gamesRes = await client.callTool({
      name: "list_allowed_games",
      arguments: {},
    });
    assert.equal(
      recordedRequests.at(-1).pathname,
      "/servers/a1b2c3d4/allowed-games"
    );
    assert.match(gamesRes.content[0].text, /minecraft/);

    // 9. switch_game safety confirmation & execution
    const reqCountBeforeSwitchGame = recordedRequests.length;
    const unconfirmedGame = await client.callTool({
      name: "switch_game",
      arguments: { game_type: "minecraft", confirm: false },
    });
    assert.equal(unconfirmedGame.isError, true);
    assert.equal(recordedRequests.length, reqCountBeforeSwitchGame);

    await client.callTool({
      name: "switch_game",
      arguments: { game_type: "minecraft", confirm: true },
    });
    assert.equal(recordedRequests.at(-1).method, "POST");
    assert.equal(
      recordedRequests.at(-1).pathname,
      "/servers/a1b2c3d4/game-switch"
    );
    assert.deepEqual(recordedRequests.at(-1).body, { game_type: "minecraft" });

    // 10. switch_modpack validation, safety confirmation, and both payload modes
    const reqCountBeforeModpack = recordedRequests.length;
    const unconfirmedModpack = await client.callTool({
      name: "switch_modpack",
      arguments: { modpack_id: 1, confirm: false },
    });
    assert.equal(unconfirmedModpack.isError, true);

    const bothModpack = await client.callTool({
      name: "switch_modpack",
      arguments: { modpack_id: 1, file_name: "pack.zip", confirm: true },
    });
    assert.equal(bothModpack.isError, true);

    const neitherModpack = await client.callTool({
      name: "switch_modpack",
      arguments: { confirm: true },
    });
    assert.equal(neitherModpack.isError, true);
    assert.equal(recordedRequests.length, reqCountBeforeModpack);

    await client.callTool({
      name: "switch_modpack",
      arguments: { modpack_id: 42, confirm: true },
    });
    assert.equal(
      recordedRequests.at(-1).pathname,
      "/servers/a1b2c3d4/modpack-switch"
    );
    assert.deepEqual(recordedRequests.at(-1).body, { modpack_id: 42 });

    await client.callTool({
      name: "switch_modpack",
      arguments: { file_name: "atm9.zip", confirm: true },
    });
    assert.deepEqual(recordedRequests.at(-1).body, { file_name: "atm9.zip" });

    // 11. read_file_contents returns raw text/plain
    const fileRes = await client.callTool({
      name: "read_file_contents",
      arguments: { file: "/server.properties" },
    });
    assert.equal(fileRes.isError, undefined);
    assert.equal(
      recordedRequests.at(-1).pathname,
      "/servers/a1b2c3d4/files/contents"
    );
    assert.deepEqual(recordedRequests.at(-1).searchParams, {
      file: "/server.properties",
    });
    assert.equal(
      fileRes.content[0].text,
      "motd=Welcome to Minekuai\nmax-players=20\n"
    );

    // 12. get_config masks secret key
    const configRes = await client.callTool({
      name: "get_config",
      arguments: {},
    });
    const configText = configRes.content[0].text;
    assert.equal(configText.includes("mkc_test_secret_9876"), false);
    assert.match(configText, /mkc_\*\*\*\*9876/);
    assert.match(configText, /"defaultServerId": "a1b2c3d4"/);

    // 13. set_config updates default server_id & api_key at runtime
    const setRes = await client.callTool({
      name: "set_config",
      arguments: {
        server_id: "newid123",
        api_key: "mkc_new_secret_5555",
      },
    });
    assert.equal(setRes.isError, undefined);
    assert.match(setRes.content[0].text, /mkc_\*\*\*\*5555/);

    await client.callTool({
      name: "get_server",
      arguments: {},
    });
    assert.equal(recordedRequests.at(-1).pathname, "/servers/newid123");
    assert.equal(
      recordedRequests.at(-1).authorization,
      "Bearer mkc_new_secret_5555"
    );

    // Clearing server_id makes instance call without server_id/server_name fail cleanly
    await client.callTool({
      name: "set_config",
      arguments: { server_id: "" },
    });
    const missingServerRes = await client.callTool({
      name: "get_server",
      arguments: {},
    });
    assert.equal(missingServerRes.isError, true);
    assert.match(missingServerRes.content[0].text, /未指定实例 ID/);

    // 14. HTTP error status codes propagate cleanly with isError: true
    for (const [status, errorMsg] of [
      [401, "Invalid API key"],
      [403, "IP not in whitelist"],
      [404, "Server not found"],
      [409, "Server is offline"],
      [422, "Validation failed"],
      [429, "Too many requests"],
    ]) {
      nextForcedError = { status, error: errorMsg };
      const errRes = await client.callTool({
        name: "list_servers",
        arguments: {},
      });
      assert.equal(errRes.isError, true);
      assert.match(
        errRes.content[0].text,
        new RegExp(`HTTP ${status}.*${errorMsg}`)
      );
    }
  } finally {
    await client.close();
    await new Promise((resolve) => mockServer.close(resolve));
  }
});

test("Multi-instance mode without server_id supports server_name resolution, overview, and batch operations", async () => {
  const serversData = [
    {
      identifier: "a1b2c3d4",
      name: "Survival",
      state: "running",
      resources: { cpu_absolute: 25.5, memory_bytes: 1024 },
    },
    {
      identifier: "e5f6g7h8",
      name: "Creative",
      state: "offline",
      resources: { cpu_absolute: 0, memory_bytes: 0 },
    },
    {
      identifier: "99887766",
      name: "Survival Modpack",
      state: "running",
      resources: { cpu_absolute: 62.1, memory_bytes: 4096 },
    },
  ];

  const recordedRequests = [];

  const mockServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const parsedBody = rawBody ? JSON.parse(rawBody) : undefined;
    const url = new URL(req.url, "http://127.0.0.1");

    recordedRequests.push({
      method: req.method,
      pathname: url.pathname,
      searchParams: Object.fromEntries(url.searchParams.entries()),
      body: parsedBody,
    });

    if (req.method === "GET" && url.pathname === "/servers") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: serversData.map((s) => ({
            attributes: { identifier: s.identifier, name: s.name },
          })),
          meta: { pagination: { total_pages: 1 } },
        })
      );
      return;
    }

    if (req.method === "GET" && /^\/servers\/[^/]+$/.test(url.pathname)) {
      const id = url.pathname.split("/")[2];
      const found = serversData.find((s) => s.identifier === id);
      if (!found) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Server not found" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          identifier: found.identifier,
          name: found.name,
          stats: {
            attributes: {
              current_state: found.state,
              resources: found.resources,
            },
          },
        })
      );
      return;
    }

    if (req.method === "POST") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: true }));
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });

  await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  const address = mockServer.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  // Spawn WITHOUT --server-id and WITHOUT MINEKUAI_SERVER_ID
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      path.join(projectRoot, "dist", "index.js"),
      "--api-key",
      "mkc_multi_secret_8888",
      "--base-url",
      baseUrl,
    ],
    stderr: "pipe",
  });

  const client = new Client(
    { name: "minekuai-multi-client", version: "1.0.0" },
    { capabilities: {} }
  );

  try {
    await client.connect(transport);

    // 1. get_config shows null defaultServerId
    const cfgRes = await client.callTool({ name: "get_config", arguments: {} });
    const cfg = JSON.parse(cfgRes.content[0].text);
    assert.equal(cfg.defaultServerId, null);
    assert.equal(cfg.apiKeyConfigured, true);

    // 2. get_all_servers_status returns all 3 instances with live states
    const overviewRes = await client.callTool({
      name: "get_all_servers_status",
      arguments: {},
    });
    assert.equal(overviewRes.isError, undefined);
    const overview = JSON.parse(overviewRes.content[0].text);
    assert.equal(overview.total, 3);
    assert.deepEqual(
      overview.servers.map((s) => ({
        identifier: s.identifier,
        name: s.name,
        state: s.state,
      })),
      [
        { identifier: "a1b2c3d4", name: "Survival", state: "running" },
        { identifier: "e5f6g7h8", name: "Creative", state: "offline" },
        { identifier: "99887766", name: "Survival Modpack", state: "running" },
      ]
    );

    // 3. get_all_servers_status with name_filter
    const filteredRes = await client.callTool({
      name: "get_all_servers_status",
      arguments: { name_filter: "survival" },
    });
    const filtered = JSON.parse(filteredRes.content[0].text);
    assert.equal(filtered.total, 2);
    assert.deepEqual(
      filtered.servers.map((s) => s.identifier),
      ["a1b2c3d4", "99887766"]
    );

    // 4. server_name exact match ("Survival" uniquely picks a1b2c3d4, not Survival Modpack)
    const exactRes = await client.callTool({
      name: "get_server",
      arguments: { server_name: "survival" },
    });
    assert.equal(exactRes.isError, undefined);
    assert.equal(recordedRequests.at(-1).pathname, "/servers/a1b2c3d4");

    // 5. server_name unique substring match ("Creat" -> e5f6g7h8)
    const subRes = await client.callTool({
      name: "send_power_signal",
      arguments: { signal: "start", server_name: "Creat" },
    });
    assert.equal(subRes.isError, undefined);
    assert.equal(recordedRequests.at(-1).pathname, "/servers/e5f6g7h8/power");
    assert.deepEqual(recordedRequests.at(-1).body, { signal: "start" });

    // 6. server_name ambiguous match ("Sur" matches both Survival & Survival Modpack)
    const ambiguousRes = await client.callTool({
      name: "get_server",
      arguments: { server_name: "Sur" },
    });
    assert.equal(ambiguousRes.isError, true);
    assert.match(ambiguousRes.content[0].text, /Survival \(a1b2c3d4\)/);
    assert.match(ambiguousRes.content[0].text, /Survival Modpack \(99887766\)/);

    // 7. server_name not found
    const notFoundRes = await client.callTool({
      name: "get_server",
      arguments: { server_name: "NonExistent" },
    });
    assert.equal(notFoundRes.isError, true);
    assert.match(notFoundRes.content[0].text, /未找到名称匹配 "NonExistent"/);

    // 8. batch_power_signal guards & execution
    const reqCountBeforeBatchPower = recordedRequests.length;
    const unconfirmedBatch = await client.callTool({
      name: "batch_power_signal",
      arguments: { signal: "restart", all: true, confirm: false },
    });
    assert.equal(unconfirmedBatch.isError, true);

    const noTargetBatch = await client.callTool({
      name: "batch_power_signal",
      arguments: { signal: "restart", confirm: true },
    });
    assert.equal(noTargetBatch.isError, true);
    assert.equal(recordedRequests.length, reqCountBeforeBatchPower);

    // By server_names
    const byNamesRes = await client.callTool({
      name: "batch_power_signal",
      arguments: {
        signal: "restart",
        server_names: ["Creative", "Survival Modpack"],
        confirm: true,
      },
    });
    assert.equal(byNamesRes.isError, undefined);
    const byNames = JSON.parse(byNamesRes.content[0].text);
    assert.equal(byNames.total, 2);
    assert.equal(byNames.succeeded, 2);
    assert.equal(byNames.failed, 0);

    // By all: true
    const allPowerRes = await client.callTool({
      name: "batch_power_signal",
      arguments: { signal: "stop", all: true, confirm: true },
    });
    const allPower = JSON.parse(allPowerRes.content[0].text);
    assert.equal(allPower.total, 3);
    assert.equal(allPower.succeeded, 3);

    // 9. batch_send_command with all_running: true skips offline Creative
    const beforeCmdCount = recordedRequests.length;
    const allRunningCmdRes = await client.callTool({
      name: "batch_send_command",
      arguments: { command: "say Maintenance soon", all_running: true },
    });
    assert.equal(allRunningCmdRes.isError, undefined);
    const allRunningCmd = JSON.parse(allRunningCmdRes.content[0].text);
    assert.equal(allRunningCmd.total, 2);
    assert.equal(allRunningCmd.succeeded, 2);
    assert.equal(allRunningCmd.skipped.length, 1);
    assert.equal(allRunningCmd.skipped[0].identifier, "e5f6g7h8");

    const cmdRequests = recordedRequests
      .slice(beforeCmdCount)
      .filter((r) => r.method === "POST" && r.pathname.endsWith("/command"));
    assert.deepEqual(
      cmdRequests.map((r) => r.pathname).sort(),
      ["/servers/99887766/command", "/servers/a1b2c3d4/command"]
    );

    // 10. batch_send_command with explicit server_ids & missing targets validation
    const explicitCmdRes = await client.callTool({
      name: "batch_send_command",
      arguments: {
        command: "save-all",
        server_ids: ["a1b2c3d4", "a1b2c3d4"],
      },
    });
    const explicitCmd = JSON.parse(explicitCmdRes.content[0].text);
    assert.equal(explicitCmd.total, 1);
    assert.equal(explicitCmd.succeeded, 1);

    const noTargetCmdRes = await client.callTool({
      name: "batch_send_command",
      arguments: { command: "save-all" },
    });
    assert.equal(noTargetCmdRes.isError, true);
  } finally {
    await client.close();
    await new Promise((resolve) => mockServer.close(resolve));
  }
});
