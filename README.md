# Minekuai MCP Server（多实例版）

用于通过 AI 助手管理 **Minekuai 游戏服务器实例** 的 Model Context Protocol (MCP) 服务器，完整封装了 Minekuai Client API（`https://api.minekuai.cn/panel/client-api`）。

**开箱即用的多实例管理**：只需配置 **API 密钥（`MINEKUAI_API_KEY`）**，无需预先填写任何实例 ID，即可同时查看、检索、操作与批量管理当前密钥名下的所有实例！同时也兼容可选配置默认实例 ID。

---

## 快速接入（推荐：不填写实例 ID）

### Antigravity (`~/.gemini/config/mcp_config.json`)

```json
{
  "mcpServers": {
    "minekuai": {
      "command": "node",
      "args": [
        "/path/to/minekuai-mcp/dist/index.js"
      ],
      "env": {
        "MINEKUAI_API_KEY": "mkc_你的完整密钥"
      }
    }
  }
}
```

### Claude Desktop / Cursor（命令行参数方式）

```json
{
  "mcpServers": {
    "minekuai": {
      "command": "node",
      "args": [
        "/path/to/minekuai-mcp/dist/index.js",
        "--api-key",
        "mkc_你的完整密钥"
      ]
    }
  }
}
```

> 请将上方配置中的 `/path/to/minekuai-mcp` 替换为你本地实际克隆并构建后的目录路径。

接入后，你可以直接对 AI 说：
- “帮我查看所有服务器当前的运行状态和 CPU/内存占用” -> 自动调用 `get_all_servers_status`
- “重启名字叫 Survival 的服务器” -> 自动用 `server_name: "Survival"` 解析并调用 `send_power_signal`
- “给所有运行中的服务器发一条公告：`say 服务器将于 10 分钟后维护`” -> 自动调用 `batch_send_command`（`all_running: true`）
- “关闭 Creative 和 Lobby 两个实例” -> 自动调用 `batch_power_signal`

---

## 功能与工具列表（共 15 个工具）

### 多实例总览与批量操作
| 工具名 | 用途 | 说明 |
| --- | --- | --- |
| `list_servers` | `GET /servers` | 分页获取实例列表，含 8 位短 UUID (`identifier`) 与名称 |
| `get_all_servers_status` | 多实例状态总览 | 一次拉取全部实例并并发查询实时 `state` 与 `resources`，支持 `name_filter` 过滤 |
| `batch_power_signal` | 批量电源控制 | 按 `server_ids` / `server_names` / `all: true` 批量 `start`/`stop`/`restart`/`kill`（需 `confirm: true`） |
| `batch_send_command` | 批量发送控制台命令 | 按 `server_ids` / `server_names` 或 `all_running: true`（自动跳过未运行实例）群发命令 |

### 单实例精细管理（均支持 `server_id` 或 `server_name` 二选一）
| 工具名 | 对应接口 | 说明 |
| --- | --- | --- |
| `get_server` | `GET /servers/{id}` | 查询单个实例信息与实时状态 |
| `send_power_signal` | `POST /servers/{id}/power` | 电源控制：`start` / `stop` / `restart` / `kill` |
| `send_command` | `POST /servers/{id}/command` | 向运行中的实例控制台发送命令 |
| `get_startup_variables` | `GET /servers/{id}/startup` | 读取全部启动变量（`env_variable`）与启动命令 |
| `update_startup_variable` | `PUT /servers/{id}/startup/variable` | 修改单个启动变量（`key` / `value`） |
| `list_allowed_games` | `GET /servers/{id}/allowed-games` | 查看当前套餐可切换的游戏列表（`game_type` 合法值） |
| `switch_game` | `POST /servers/{id}/game-switch` | 切换游戏（**高危：会清空实例文件**，需 `confirm: true`，60 秒冷却） |
| `switch_modpack` | `POST /servers/{id}/modpack-switch` | 切换整合包（`modpack_id` 或 `file_name` 二选一，**高危：会清空实例文件**，需 `confirm: true`，60 秒冷却） |
| `read_file_contents` | `GET /servers/{id}/files/contents` | 读取实例文件原文（上限 1MB，超过返回 400） |

### 会话配置管理
| 工具名 | 用途 | 说明 |
| --- | --- | --- |
| `get_config` | 查看当前配置 | 查看基础 URL、可选默认实例 ID、超时时间与脱敏 API 密钥（如 `mkc_****1234`） |
| `set_config` | 动态修改配置 | 会话内切换 `api_key`、设置/清除可选 `server_id`、修改 `base_url` 或 `timeout_ms` |

---

## 实例解析规则与安全限制
- **`server_name` 自动解析**：传入 `server_name` 时，会先进行不区分大小写的精确匹配；若无精确匹配则尝试唯一子串匹配；若匹配到多个同名/相似实例，会列出候选 `名称 (identifier)` 提示进一步指定。
- **限流与并发保护**：Minekuai API 每把密钥限 **300 次/分钟**；批量工具内置最大并发数 **5**，避免触发限流。
- **高危二次确认**：`batch_power_signal`、`switch_game`、`switch_modpack` 均强制要求传入 `confirm: true`。

---

## 构建与测试

```powershell
npm install
npm run typecheck
npm run build
npm test
```

## 可选配置项与优先级
配置优先级从高到低：`工具单次参数 (server_id / server_name)` > `set_config 运行时覆盖` > `CLI 参数` > `环境变量` > `config.json` > `默认值`。
- 环境变量：`MINEKUAI_API_KEY`（必填或运行时通过 `set_config` 设置）、`MINEKUAI_SERVER_ID`（可选）、`MINEKUAI_BASE_URL`、`MINEKUAI_CONFIG_PATH`、`MINEKUAI_TIMEOUT_MS`
- CLI 参数：`--api-key`、`--server-id`（可选）、`--base-url`、`--config`、`--timeout`
- 配置文件参考：[config.example.json](./config.example.json)

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。
