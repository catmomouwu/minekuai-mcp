import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { MinekuaiClient } from "./client.js";
import { ConfigStore } from "./config.js";

const serverIdSchema = z
  .string()
  .trim()
  .min(1)
  .optional()
  .describe(
    "目标实例短 UUID (identifier，例如 a1b2c3d4)。多实例模式下可直接指定任意实例 ID；若提供 server_name 也可按名称解析。"
  );

const serverNameSchema = z
  .string()
  .trim()
  .min(1)
  .optional()
  .describe(
    "目标实例名称（如“Survival”），未传 server_id 时会从实例列表自动匹配解析（支持精确或唯一子串匹配）。"
  );

function formatResultText(data: unknown): string {
  if (typeof data === "string") {
    return data;
  }
  return JSON.stringify(data, null, 2);
}

async function runTool(fn: () => Promise<unknown> | unknown): Promise<CallToolResult> {
  try {
    const result = await fn();
    return {
      content: [
        {
          type: "text",
          text: formatResultText(result),
        },
      ],
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      content: [
        {
          type: "text",
          text: message,
        },
      ],
      isError: true,
    };
  }
}

export interface CreateServerOptions {
  fetchImpl?: typeof fetch;
}

export function createMinekuaiMcpServer(
  configStore: ConfigStore,
  options: CreateServerOptions = {}
): McpServer {
  const server = new McpServer({
    name: "minekuai-mcp",
    version: "1.0.0",
  });

  const client = new MinekuaiClient(() => configStore.get(), options.fetchImpl);

  server.registerTool(
    "list_servers",
    {
      title: "获取实例列表",
      description:
        "获取当前 API 密钥有权限的所有 Minekuai 实例列表（分页），返回结果中包含各实例的 8 位短 UUID (identifier) 与名称。",
      inputSchema: {
        page: z.number().int().positive().optional().describe("页码（从 1 开始）"),
        per_page: z.number().int().positive().max(100).optional().describe("每页数量"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ page, per_page }) =>
      runTool(() => client.listServers({ page, per_page }))
  );

  server.registerTool(
    "get_all_servers_status",
    {
      title: "批量获取全部实例实时状态与资源占用",
      description:
        "无需预先配置实例 ID，一次调用自动拉取所有有权限的实例并并发查询各自实时运行状态（state）与资源占用（CPU/内存/磁盘）。支持按名称或 ID 子串过滤。",
      inputSchema: {
        name_filter: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("可选：按实例名称或 identifier 子串过滤（不区分大小写）"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ name_filter }) =>
      runTool(() => client.getAllServersStatus({ nameFilter: name_filter }))
  );

  server.registerTool(
    "get_server",
    {
      title: "获取单个实例详情与实时状态",
      description:
        "获取指定实例（支持传入 server_id 或 server_name）的基本信息与实时资源状态（stats.attributes.current_state 为运行状态，resources 包含 CPU、内存、磁盘占用）。",
      inputSchema: {
        server_id: serverIdSchema,
        server_name: serverNameSchema,
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ server_id, server_name }) =>
      runTool(() => client.getServer({ serverId: server_id, serverName: server_name }))
  );

  server.registerTool(
    "send_power_signal",
    {
      title: "实例电源控制",
      description:
        "向指定实例（支持传入 server_id 或 server_name）发送电源控制信号：start（启动）、stop（正常关闭）、restart（重启）、kill（强制关闭）。",
      inputSchema: {
        signal: z
          .enum(["start", "stop", "restart", "kill"])
          .describe("电源信号：start | stop | restart | kill"),
        server_id: serverIdSchema,
        server_name: serverNameSchema,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
      },
    },
    async ({ signal, server_id, server_name }) =>
      runTool(() =>
        client.sendPowerSignal(signal, {
          serverId: server_id,
          serverName: server_name,
        })
      )
  );

  server.registerTool(
    "batch_power_signal",
    {
      title: "批量电源控制（多实例）",
      description:
        "同时向多个实例或全部实例发送电源控制信号（start/stop/restart/kill）。必须至少提供 server_ids、server_names 或 all=true 之一，且必须传入 confirm=true 才会执行。",
      inputSchema: {
        signal: z
          .enum(["start", "stop", "restart", "kill"])
          .describe("电源信号：start | stop | restart | kill"),
        server_ids: z
          .array(z.string().trim().min(1))
          .optional()
          .describe("目标实例 ID 列表"),
        server_names: z
          .array(z.string().trim().min(1))
          .optional()
          .describe("目标实例名称列表（自动解析为 identifier）"),
        all: z
          .boolean()
          .optional()
          .describe("为 true 时对当前 API 密钥下的所有实例执行"),
        confirm: z
          .boolean()
          .describe("批量操作二次确认：必须为 true 才会真正发送电源信号"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
      },
    },
    async ({ signal, server_ids, server_names, all, confirm }) =>
      runTool(() => {
        if (confirm !== true) {
          throw new Error(
            "操作已拒绝：batch_power_signal 会同时影响多个（或全部）实例的电源状态。请在确认目标与影响后将 confirm 参数设为 true 再调用。"
          );
        }
        const hasTargets =
          all === true ||
          (server_ids !== undefined && server_ids.length > 0) ||
          (server_names !== undefined && server_names.length > 0);
        if (!hasTargets) {
          throw new Error(
            "参数错误：请至少指定 server_ids、server_names 或 all=true 之一。"
          );
        }
        return client.batchPowerSignal(signal, {
          serverIds: server_ids,
          serverNames: server_names,
          all,
        });
      })
  );

  server.registerTool(
    "send_command",
    {
      title: "发送控制台命令",
      description:
        "向正在运行的指定实例（支持传入 server_id 或 server_name）控制台发送一条命令（如 say hello）。实例必须处于运行中状态，命令会记入实例活动日志。",
      inputSchema: {
        command: z.string().min(1).describe("要执行的控制台命令"),
        server_id: serverIdSchema,
        server_name: serverNameSchema,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
      },
    },
    async ({ command, server_id, server_name }) =>
      runTool(() =>
        client.sendCommand(command, {
          serverId: server_id,
          serverName: server_name,
        })
      )
  );

  server.registerTool(
    "batch_send_command",
    {
      title: "批量发送控制台命令（多实例）",
      description:
        "同时向多个实例（server_ids / server_names）或所有正在运行的实例（all_running=true，自动跳过未运行实例）发送同一条控制台命令。",
      inputSchema: {
        command: z.string().min(1).describe("要执行的控制台命令"),
        server_ids: z
          .array(z.string().trim().min(1))
          .optional()
          .describe("目标实例 ID 列表"),
        server_names: z
          .array(z.string().trim().min(1))
          .optional()
          .describe("目标实例名称列表（自动解析为 identifier）"),
        all_running: z
          .boolean()
          .optional()
          .describe("为 true 时自动筛选所有 state === running 的实例并发送命令"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
      },
    },
    async ({ command, server_ids, server_names, all_running }) =>
      runTool(() => {
        const hasTargets =
          all_running === true ||
          (server_ids !== undefined && server_ids.length > 0) ||
          (server_names !== undefined && server_names.length > 0);
        if (!hasTargets) {
          throw new Error(
            "参数错误：请至少指定 server_ids、server_names 或 all_running=true 之一。"
          );
        }
        return client.batchSendCommand(command, {
          serverIds: server_ids,
          serverNames: server_names,
          allRunning: all_running,
        });
      })
  );

  server.registerTool(
    "get_startup_variables",
    {
      title: "读取启动变量与启动命令",
      description:
        "读取指定实例（支持传入 server_id 或 server_name）的全部启动变量（env_variable）与启动命令，可用于查询修改启动参数前所需的变量名。",
      inputSchema: {
        server_id: serverIdSchema,
        server_name: serverNameSchema,
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ server_id, server_name }) =>
      runTool(() =>
        client.getStartupVariables({
          serverId: server_id,
          serverName: server_name,
        })
      )
  );

  server.registerTool(
    "update_startup_variable",
    {
      title: "修改启动变量",
      description:
        "修改指定实例（支持传入 server_id 或 server_name）的单个启动变量（游戏设置）。变量名 key 须以 get_startup_variables 返回的 env_variable 为准。",
      inputSchema: {
        key: z.string().min(1).describe("启动变量名（env_variable），例如 MAX_PLAYERS"),
        value: z.string().describe("要设置的新值（字符串）"),
        server_id: serverIdSchema,
        server_name: serverNameSchema,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ key, value, server_id, server_name }) =>
      runTool(() =>
        client.updateStartupVariable(key, value, {
          serverId: server_id,
          serverName: server_name,
        })
      )
  );

  server.registerTool(
    "list_allowed_games",
    {
      title: "获取可切换游戏列表",
      description:
        "获取指定实例（支持传入 server_id 或 server_name）当前套餐允许切换的游戏列表及对应的 game_type 合法值。",
      inputSchema: {
        server_id: serverIdSchema,
        server_name: serverNameSchema,
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ server_id, server_name }) =>
      runTool(() =>
        client.listAllowedGames({
          serverId: server_id,
          serverName: server_name,
        })
      )
  );

  server.registerTool(
    "switch_game",
    {
      title: "切换游戏（高危：会清空实例文件）",
      description:
        "切换指定实例（支持传入 server_id 或 server_name）的游戏类型。警告：此操作会删除实例全部文件并重装，且每实例有 60 秒冷却时间！必须显式传入 confirm=true 才会执行。",
      inputSchema: {
        game_type: z
          .string()
          .min(1)
          .describe("目标游戏类型（从 list_allowed_games 获取），例如 minecraft"),
        confirm: z
          .boolean()
          .describe("破坏性操作二次确认：必须为 true 才会真正清空文件并切换游戏"),
        server_id: serverIdSchema,
        server_name: serverNameSchema,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
      },
    },
    async ({ game_type, confirm, server_id, server_name }) =>
      runTool(() => {
        if (confirm !== true) {
          throw new Error(
            "操作已拒绝：switch_game 会删除该实例的全部文件并重装，且有 60 秒冷却期。请在确认风险后将 confirm 参数设为 true 再调用。"
          );
        }
        return client.switchGame(game_type, {
          serverId: server_id,
          serverName: server_name,
        });
      })
  );

  server.registerTool(
    "switch_modpack",
    {
      title: "切换我的世界整合包（高危：会清空实例文件）",
      description:
        "切换指定实例（支持传入 server_id 或 server_name）的我的世界整合包（传入 modpack_id 或 file_name 二选一）。警告：此操作会删除实例全部文件并重装，且每实例有 60 秒冷却时间！必须显式传入 confirm=true 才会执行。",
      inputSchema: {
        modpack_id: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("整合包 ID（与 file_name 二选一）"),
        file_name: z
          .string()
          .min(1)
          .optional()
          .describe("整合包文件名，如 xxx.zip（与 modpack_id 二选一）"),
        confirm: z
          .boolean()
          .describe("破坏性操作二次确认：必须为 true 才会真正清空文件并切换整合包"),
        server_id: serverIdSchema,
        server_name: serverNameSchema,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
      },
    },
    async ({ modpack_id, file_name, confirm, server_id, server_name }) =>
      runTool(() => {
        if (confirm !== true) {
          throw new Error(
            "操作已拒绝：switch_modpack 会删除该实例的全部文件并重装，且有 60 秒冷却期。请在确认风险后将 confirm 参数设为 true 再调用。"
          );
        }
        const hasId = modpack_id !== undefined;
        const hasFile = file_name !== undefined && file_name.trim().length > 0;
        if (hasId === hasFile) {
          throw new Error(
            "参数错误：modpack_id 与 file_name 必须且只能提供其中一个。"
          );
        }
        const payload = hasId
          ? { modpack_id: modpack_id! }
          : { file_name: file_name!.trim() };
        return client.switchModpack(payload, {
          serverId: server_id,
          serverName: server_name,
        });
      })
  );

  server.registerTool(
    "read_file_contents",
    {
      title: "读取实例文件内容",
      description:
        "按路径读取指定实例（支持传入 server_id 或 server_name）内的文本文件内容（例如 /server.properties）。上限 1MB，超过 1MB 会返回 HTTP 400。",
      inputSchema: {
        file: z.string().min(1).describe("文件路径，例如 /server.properties"),
        server_id: serverIdSchema,
        server_name: serverNameSchema,
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ file, server_id, server_name }) =>
      runTool(() =>
        client.readFileContents(file, {
          serverId: server_id,
          serverName: server_name,
        })
      )
  );

  server.registerTool(
    "get_config",
    {
      title: "查看当前 MCP 配置（脱敏）",
      description:
        "查看当前会话生效的配置信息，包括 API 基础 URL、默认实例 ID（多实例模式下可为 null）、超时时间、配置文件路径以及脱敏后的 API 密钥状态（不会泄露完整密钥）。",
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async () => runTool(() => configStore.getPublicSnapshot())
  );

  server.registerTool(
    "set_config",
    {
      title: "动态修改会话配置（密钥 / 可选默认实例 ID）",
      description:
        "在当前运行中的 MCP 会话内动态设置或覆盖 API 密钥、可选默认实例 ID（传空字符串可清除默认实例 ID 以恢复纯多实例模式）、基础 URL 或请求超时时间。仅保存在内存中，重启后恢复初始配置。",
      inputSchema: {
        api_key: z.string().optional().describe("新的 Minekuai API 密钥（mkc_ 开头）"),
        server_id: z
          .string()
          .optional()
          .describe("可选默认实例 ID（8 位短 UUID）；传入空字符串 \"\" 可清除默认实例 ID"),
        base_url: z.string().optional().describe("自定义 API 基础 URL"),
        timeout_ms: z.number().int().positive().optional().describe("HTTP 请求超时毫秒数"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ api_key, server_id, base_url, timeout_ms }) =>
      runTool(() => {
        configStore.update({
          apiKey: api_key,
          serverId: server_id,
          baseUrl: base_url,
          timeoutMs: timeout_ms,
        });
        return {
          updated: true,
          config: configStore.getPublicSnapshot(),
        };
      })
  );

  return server;
}
