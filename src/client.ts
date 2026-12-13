import { MinekuaiConfig, validateServerId } from "./config.js";

export type PowerSignal = "start" | "stop" | "restart" | "kill";

export type ModpackSwitchPayload =
  | { modpack_id: number }
  | { file_name: string };

export type ServerTarget =
  | string
  | {
      serverId?: string;
      serverName?: string;
    };

export interface ServerSummary {
  identifier: string;
  name: string;
  raw: unknown;
}

export interface ServerStatusEntry {
  identifier: string;
  name: string;
  state: string | null;
  resources: unknown;
  details?: unknown;
  error?: string;
}

export interface BatchActionResultItem {
  identifier: string;
  name?: string;
  ok: boolean;
  response?: unknown;
  error?: string;
}

export interface BatchSkippedItem {
  identifier: string;
  name: string;
  state: string | null;
  reason: string;
}

export class MinekuaiApiError extends Error {
  readonly status?: number;
  readonly code?: string;
  readonly details?: unknown;

  constructor(
    message: string,
    options?: { status?: number; code?: string; details?: unknown }
  ) {
    super(message);
    this.name = "MinekuaiApiError";
    this.status = options?.status;
    this.code = options?.code;
    this.details = options?.details;
  }
}

const STATUS_HINTS: Record<number, string> = {
  400: "请求无效或文件大小超过 1MB 上限（大文件请在面板网页下载）。",
  401: "API 密钥无效或已失效，请检查 MINEKUAI_API_KEY 或通过 set_config 重新配置。",
  403: "无权限访问该实例，或当前请求 IP 不在密钥白名单内。",
  404: "实例或目标资源不存在，请核对 8 位短 UUID (identifier)。",
  409: "实例当前状态不允许此操作（例如未运行无法发命令，或正处于 60 秒切换冷却期）。",
  422: "请求参数校验失败，请检查传入字段与取值。",
  429: "触发 API 限流（每把密钥限 300 次/分钟，切换游戏/整合包每实例 60 秒冷却），请稍后重试。",
};

const DEFAULT_BATCH_CONCURRENCY = 5;

interface RequestOptions {
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  responseType?: "json" | "text";
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

function pickString(
  obj: Record<string, unknown> | undefined,
  keys: string[]
): string | undefined {
  if (!obj) {
    return undefined;
  }
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

/**
 * Extracts normalized server summaries and pagination metadata from varied `/servers` response shapes.
 */
export function extractServersFromListResponse(payload: unknown): {
  items: ServerSummary[];
  totalPages?: number;
} {
  let rawItems: unknown[] = [];
  let totalPages: number | undefined;

  if (Array.isArray(payload)) {
    rawItems = payload;
  } else {
    const root = asRecord(payload);
    if (root) {
      if (Array.isArray(root.data)) {
        rawItems = root.data;
      } else if (Array.isArray(root.servers)) {
        rawItems = root.servers;
      }
      const meta = asRecord(root.meta);
      const pagination = asRecord(meta?.pagination);
      if (typeof pagination?.total_pages === "number" && pagination.total_pages > 0) {
        totalPages = pagination.total_pages;
      } else if (typeof root.total_pages === "number" && root.total_pages > 0) {
        totalPages = root.total_pages;
      }
    }
  }

  const items: ServerSummary[] = [];
  for (const entry of rawItems) {
    const rec = asRecord(entry);
    if (!rec) {
      continue;
    }
    const attrs = asRecord(rec.attributes);
    const identifier =
      pickString(attrs, ["identifier", "uuid_short", "uuidShort"]) ??
      pickString(rec, ["identifier", "uuid_short", "uuidShort", "id"]);
    if (!identifier) {
      continue;
    }
    const name =
      pickString(attrs, ["name", "title"]) ??
      pickString(rec, ["name", "title"]) ??
      identifier;
    items.push({ identifier, name, raw: entry });
  }

  return { items, totalPages };
}

function extractServerStateAndResources(details: unknown): {
  state: string | null;
  resources: unknown;
} {
  const root = asRecord(details);
  const stats = asRecord(root?.stats);
  const statsAttrs = asRecord(stats?.attributes);
  const rootAttrs = asRecord(root?.attributes);

  const state =
    pickString(statsAttrs, ["current_state", "state"]) ??
    pickString(rootAttrs, ["current_state", "state"]) ??
    pickString(root, ["current_state", "state"]) ??
    null;

  const resources =
    statsAttrs?.resources ?? rootAttrs?.resources ?? root?.resources ?? null;

  return { state, resources };
}

function matchServerByName(servers: ServerSummary[], serverName: string): ServerSummary {
  const needle = serverName.trim().toLowerCase();
  if (!needle) {
    throw new MinekuaiApiError("server_name 不能为空。", {
      code: "INVALID_SERVER_NAME",
    });
  }

  const formatCandidates = (list: ServerSummary[]): string =>
    list.map((s) => `${s.name} (${s.identifier})`).join("、");

  const exactMatches = servers.filter(
    (s) => s.name.trim().toLowerCase() === needle
  );
  if (exactMatches.length === 1) {
    return exactMatches[0];
  }
  if (exactMatches.length > 1) {
    throw new MinekuaiApiError(
      `存在多个完全匹配名称 "${serverName}" 的实例，请改用 server_id 精确指定：${formatCandidates(exactMatches)}`,
      { code: "AMBIGUOUS_SERVER_NAME" }
    );
  }

  const subMatches = servers.filter((s) =>
    s.name.toLowerCase().includes(needle)
  );
  if (subMatches.length === 1) {
    return subMatches[0];
  }
  if (subMatches.length > 1) {
    throw new MinekuaiApiError(
      `名称 "${serverName}" 匹配到多个实例，请提供更精确的名称或直接使用 server_id：${formatCandidates(subMatches)}`,
      { code: "AMBIGUOUS_SERVER_NAME" }
    );
  }

  const available =
    servers.length > 0
      ? `当前可用实例：${formatCandidates(servers.slice(0, 20))}`
      : "当前账号下没有可用实例。";
  throw new MinekuaiApiError(
    `未找到名称匹配 "${serverName}" 的实例。${available}`,
    { code: "SERVER_NOT_FOUND" }
  );
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) {
    return [];
  }
  const results = new Array<R>(items.length);
  const workerCount = Math.min(Math.max(1, limit), items.length);
  let cursor = 0;

  async function worker(): Promise<void> {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await fn(items[idx], idx);
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

export class MinekuaiClient {
  private readonly getConfig: () => MinekuaiConfig;
  private readonly fetchImpl: typeof fetch;

  constructor(getConfig: () => MinekuaiConfig, fetchImpl: typeof fetch = fetch) {
    this.getConfig = getConfig;
    this.fetchImpl = fetchImpl;
  }

  private normalizeTarget(target?: ServerTarget): {
    serverId?: string;
    serverName?: string;
  } {
    if (typeof target === "string") {
      return { serverId: target };
    }
    return target ?? {};
  }

  /**
   * Resolves explicit server_id override, configured default serverId, or validates ID format.
   */
  resolveServerId(override?: string): string {
    const candidate = override?.trim() || this.getConfig().serverId;
    if (!candidate) {
      throw new MinekuaiApiError(
        "未指定实例 ID (server_id) 或实例名称 (server_name)，且未配置默认实例 ID。请传入 server_id / server_name（可先调用 list_servers 或 get_all_servers_status 查看所有实例）。",
        { code: "MISSING_SERVER_ID" }
      );
    }
    try {
      return validateServerId(candidate);
    } catch (err) {
      throw new MinekuaiApiError(
        err instanceof Error ? err.message : String(err),
        { code: "INVALID_SERVER_ID" }
      );
    }
  }

  /**
   * Resolves target instance identifier by: explicit serverId > explicit serverName > default serverId.
   */
  async resolveServerTarget(target?: ServerTarget): Promise<string> {
    const { serverId, serverName } = this.normalizeTarget(target);

    if (serverId !== undefined && serverId.trim().length > 0) {
      try {
        return validateServerId(serverId);
      } catch (err) {
        throw new MinekuaiApiError(
          err instanceof Error ? err.message : String(err),
          { code: "INVALID_SERVER_ID" }
        );
      }
    }

    if (serverName !== undefined && serverName.trim().length > 0) {
      const servers = await this.listAllServers();
      const matched = matchServerByName(servers, serverName);
      return validateServerId(matched.identifier);
    }

    return this.resolveServerId(undefined);
  }

  private requireApiKey(): string {
    const key = this.getConfig().apiKey?.trim();
    if (!key) {
      throw new MinekuaiApiError(
        "未配置 Minekuai API 密钥。请通过 MINEKUAI_API_KEY 环境变量、--api-key 启动参数、config.json 或调用 set_config 工具设置以 mkc_ 开头的密钥。",
        { code: "MISSING_API_KEY" }
      );
    }
    return key;
  }

  private async request<T>(
    method: string,
    path: string,
    options: RequestOptions = {}
  ): Promise<T> {
    const config = this.getConfig();
    const apiKey = this.requireApiKey();
    const responseType = options.responseType ?? "json";

    const base = config.baseUrl.replace(/\/+$/, "");
    const url = new URL(`${base}${path}`);
    if (options.query) {
      for (const [key, val] of Object.entries(options.query)) {
        if (val !== undefined && val !== "") {
          url.searchParams.set(key, String(val));
        }
      }
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
      Accept:
        responseType === "text"
          ? "text/plain, application/json"
          : "application/json",
    };

    let bodyString: string | undefined;
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      bodyString = JSON.stringify(options.body);
    } else if (responseType === "json") {
      headers["Content-Type"] = "application/json";
    }

    let response: Response;
    try {
      response = await this.fetchImpl(url.toString(), {
        method,
        headers,
        body: bodyString,
        signal: AbortSignal.timeout(config.timeoutMs),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new MinekuaiApiError(
        `请求 Minekuai API 失败 (${method} ${path}): ${msg}`,
        { code: "NETWORK_ERROR" }
      );
    }

    const rawText = await response.text();

    if (!response.ok) {
      let apiErrorMessage: string | undefined;
      let parsedDetails: unknown;
      if (rawText) {
        try {
          parsedDetails = JSON.parse(rawText) as unknown;
          if (
            parsedDetails &&
            typeof parsedDetails === "object" &&
            "error" in parsedDetails &&
            typeof (parsedDetails as { error?: unknown }).error === "string"
          ) {
            apiErrorMessage = (parsedDetails as { error: string }).error;
          }
        } catch {
          parsedDetails = rawText;
        }
      }

      const reason =
        apiErrorMessage || rawText.trim() || response.statusText || "Unknown error";
      const hint = STATUS_HINTS[response.status];
      const fullMessage = hint
        ? `Minekuai API 错误 (HTTP ${response.status}): ${reason} — ${hint}`
        : `Minekuai API 错误 (HTTP ${response.status}): ${reason}`;

      throw new MinekuaiApiError(fullMessage, {
        status: response.status,
        code: `HTTP_${response.status}`,
        details: parsedDetails,
      });
    }

    if (responseType === "text") {
      return rawText as T;
    }

    if (!rawText.trim()) {
      return {} as T;
    }

    try {
      return JSON.parse(rawText) as T;
    } catch {
      return rawText as T;
    }
  }

  async listServers(params?: { page?: number; per_page?: number }): Promise<unknown> {
    return this.request("GET", "/servers", {
      query: {
        page: params?.page,
        per_page: params?.per_page,
      },
    });
  }

  /**
   * Fetches all accessible servers across pages (up to maxPages) and deduplicates by identifier.
   */
  async listAllServers(maxPages = 20): Promise<ServerSummary[]> {
    const perPage = 50;
    const byId = new Map<string, ServerSummary>();

    for (let page = 1; page <= maxPages; page += 1) {
      const payload = await this.listServers({ page, per_page: perPage });
      const { items, totalPages } = extractServersFromListResponse(payload);

      let added = 0;
      for (const item of items) {
        if (!byId.has(item.identifier)) {
          byId.set(item.identifier, item);
          added += 1;
        }
      }

      if (totalPages !== undefined) {
        if (page >= totalPages) {
          break;
        }
      } else if (items.length < perPage || added === 0) {
        break;
      }
    }

    return Array.from(byId.values());
  }

  async getServer(target?: ServerTarget): Promise<unknown> {
    const id = encodeURIComponent(await this.resolveServerTarget(target));
    return this.request("GET", `/servers/${id}`);
  }

  async sendPowerSignal(
    signal: PowerSignal,
    target?: ServerTarget
  ): Promise<unknown> {
    const id = encodeURIComponent(await this.resolveServerTarget(target));
    return this.request("POST", `/servers/${id}/power`, {
      body: { signal },
    });
  }

  async sendCommand(command: string, target?: ServerTarget): Promise<unknown> {
    const id = encodeURIComponent(await this.resolveServerTarget(target));
    return this.request("POST", `/servers/${id}/command`, {
      body: { command },
    });
  }

  async getStartupVariables(target?: ServerTarget): Promise<unknown> {
    const id = encodeURIComponent(await this.resolveServerTarget(target));
    return this.request("GET", `/servers/${id}/startup`);
  }

  async updateStartupVariable(
    key: string,
    value: string,
    target?: ServerTarget
  ): Promise<unknown> {
    const id = encodeURIComponent(await this.resolveServerTarget(target));
    return this.request("PUT", `/servers/${id}/startup/variable`, {
      body: { key, value },
    });
  }

  async listAllowedGames(target?: ServerTarget): Promise<unknown> {
    const id = encodeURIComponent(await this.resolveServerTarget(target));
    return this.request("GET", `/servers/${id}/allowed-games`);
  }

  async switchGame(gameType: string, target?: ServerTarget): Promise<unknown> {
    const id = encodeURIComponent(await this.resolveServerTarget(target));
    return this.request("POST", `/servers/${id}/game-switch`, {
      body: { game_type: gameType },
    });
  }

  async switchModpack(
    payload: ModpackSwitchPayload,
    target?: ServerTarget
  ): Promise<unknown> {
    const id = encodeURIComponent(await this.resolveServerTarget(target));
    return this.request("POST", `/servers/${id}/modpack-switch`, {
      body: payload,
    });
  }

  async readFileContents(file: string, target?: ServerTarget): Promise<string> {
    const id = encodeURIComponent(await this.resolveServerTarget(target));
    return this.request<string>("GET", `/servers/${id}/files/contents`, {
      query: { file },
      responseType: "text",
    });
  }

  /**
   * Lists all servers (optionally filtered by name/identifier) and fetches live status for each.
   */
  async getAllServersStatus(options?: {
    nameFilter?: string;
  }): Promise<{ total: number; servers: ServerStatusEntry[] }> {
    const allServers = await this.listAllServers();
    const filter = options?.nameFilter?.trim().toLowerCase();
    const filtered = filter
      ? allServers.filter(
          (s) =>
            s.name.toLowerCase().includes(filter) ||
            s.identifier.toLowerCase().includes(filter)
        )
      : allServers;

    const entries = await mapWithConcurrency(
      filtered,
      DEFAULT_BATCH_CONCURRENCY,
      async (srv): Promise<ServerStatusEntry> => {
        try {
          const details = await this.getServer(srv.identifier);
          const { state, resources } = extractServerStateAndResources(details);
          return {
            identifier: srv.identifier,
            name: srv.name,
            state,
            resources,
            details,
          };
        } catch (err) {
          return {
            identifier: srv.identifier,
            name: srv.name,
            state: null,
            resources: null,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }
    );

    return {
      total: entries.length,
      servers: entries,
    };
  }

  /**
   * Resolves and deduplicates targets from serverIds, serverNames, and/or all=true.
   */
  async resolveBatchTargets(params: {
    serverIds?: string[];
    serverNames?: string[];
    all?: boolean;
  }): Promise<Array<{ identifier: string; name?: string }>> {
    const targets = new Map<string, { identifier: string; name?: string }>();
    const needList =
      params.all === true || (params.serverNames && params.serverNames.length > 0);
    const allServers = needList ? await this.listAllServers() : [];

    if (params.all === true) {
      for (const s of allServers) {
        targets.set(s.identifier, { identifier: s.identifier, name: s.name });
      }
    }

    if (params.serverIds) {
      for (const rawId of params.serverIds) {
        const id = validateServerId(rawId);
        if (!targets.has(id)) {
          targets.set(id, { identifier: id });
        }
      }
    }

    if (params.serverNames) {
      for (const name of params.serverNames) {
        const matched = matchServerByName(allServers, name);
        const id = validateServerId(matched.identifier);
        targets.set(id, { identifier: id, name: matched.name });
      }
    }

    const resolved = Array.from(targets.values());
    if (resolved.length === 0) {
      throw new MinekuaiApiError("未解析到任何目标实例。", {
        code: "NO_TARGET_SERVERS",
      });
    }
    return resolved;
  }

  async batchPowerSignal(
    signal: PowerSignal,
    params: { serverIds?: string[]; serverNames?: string[]; all?: boolean }
  ): Promise<{
    signal: PowerSignal;
    total: number;
    succeeded: number;
    failed: number;
    results: BatchActionResultItem[];
  }> {
    const targets = await this.resolveBatchTargets(params);
    const results = await mapWithConcurrency(
      targets,
      DEFAULT_BATCH_CONCURRENCY,
      async (t): Promise<BatchActionResultItem> => {
        try {
          const response = await this.sendPowerSignal(signal, t.identifier);
          return {
            identifier: t.identifier,
            name: t.name,
            ok: true,
            response,
          };
        } catch (err) {
          return {
            identifier: t.identifier,
            name: t.name,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }
    );

    const succeeded = results.filter((r) => r.ok).length;
    return {
      signal,
      total: results.length,
      succeeded,
      failed: results.length - succeeded,
      results,
    };
  }

  async batchSendCommand(
    command: string,
    params: { serverIds?: string[]; serverNames?: string[]; allRunning?: boolean }
  ): Promise<{
    command: string;
    total: number;
    succeeded: number;
    failed: number;
    skipped: BatchSkippedItem[];
    results: BatchActionResultItem[];
  }> {
    let targets: Array<{ identifier: string; name?: string }> = [];
    const skipped: BatchSkippedItem[] = [];

    if (params.allRunning === true) {
      const overview = await this.getAllServersStatus();
      for (const srv of overview.servers) {
        if (srv.state === "running") {
          targets.push({ identifier: srv.identifier, name: srv.name });
        } else {
          skipped.push({
            identifier: srv.identifier,
            name: srv.name,
            state: srv.state,
            reason: srv.error ? `状态查询失败: ${srv.error}` : "实例未处于 running 状态",
          });
        }
      }
    } else {
      targets = await this.resolveBatchTargets({
        serverIds: params.serverIds,
        serverNames: params.serverNames,
      });
    }

    const results = await mapWithConcurrency(
      targets,
      DEFAULT_BATCH_CONCURRENCY,
      async (t): Promise<BatchActionResultItem> => {
        try {
          const response = await this.sendCommand(command, t.identifier);
          return {
            identifier: t.identifier,
            name: t.name,
            ok: true,
            response,
          };
        } catch (err) {
          return {
            identifier: t.identifier,
            name: t.name,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }
    );

    const succeeded = results.filter((r) => r.ok).length;
    return {
      command,
      total: results.length,
      succeeded,
      failed: results.length - succeeded,
      skipped,
      results,
    };
  }
}
