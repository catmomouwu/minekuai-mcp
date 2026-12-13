import fs from "node:fs";
import path from "node:path";

export const DEFAULT_BASE_URL = "https://api.minekuai.cn/panel/client-api";
export const DEFAULT_TIMEOUT_MS = 30000;

const SERVER_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;

export interface MinekuaiConfig {
  apiKey?: string;
  serverId?: string;
  baseUrl: string;
  timeoutMs: number;
  configPath?: string;
}

export interface PublicConfigSnapshot {
  baseUrl: string;
  defaultServerId: string | null;
  apiKeyConfigured: boolean;
  apiKeyMasked: string | null;
  timeoutMs: number;
  configPath: string | null;
}

export interface ParsedCliArgs {
  apiKey?: string;
  serverId?: string;
  baseUrl?: string;
  configPath?: string;
  timeoutMs?: number;
}

interface RawConfigFile {
  apiKey?: unknown;
  serverId?: unknown;
  defaultServerId?: unknown;
  baseUrl?: unknown;
  timeoutMs?: unknown;
}

/**
 * Validates and normalizes a Minekuai server identifier (short UUID / alphanumeric slug).
 */
export function validateServerId(id: string): string {
  const trimmed = id.trim();
  if (!trimmed || !SERVER_ID_PATTERN.test(trimmed)) {
    throw new Error(
      `Invalid server_id "${id}". Expected non-empty alphanumeric string (with optional _ or -, matching ^[a-zA-Z0-9_-]+$).`
    );
  }
  return trimmed;
}

/**
 * Masks an API key for safe display, keeping prefix (e.g. mkc_) and last 4 characters.
 */
export function maskApiKey(key?: string): string | null {
  if (!key) {
    return null;
  }
  const trimmed = key.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.length <= 8) {
    return "****";
  }
  const prefix = trimmed.startsWith("mkc_") ? "mkc_" : trimmed.slice(0, 4);
  const suffix = trimmed.slice(-4);
  return `${prefix}****${suffix}`;
}

export function normalizeBaseUrl(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, "");
  if (!trimmed) {
    throw new Error("baseUrl cannot be empty.");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid baseUrl "${url}". Expected a valid http(s) URL.`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Invalid baseUrl protocol "${parsed.protocol}". Expected http: or https:.`);
  }
  return trimmed;
}

function parsePositiveTimeout(raw: unknown, sourceLabel: string): number {
  const value = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`Invalid timeoutMs from ${sourceLabel}: "${String(raw)}". Must be a positive number.`);
  }
  return Math.floor(value);
}

/**
 * Parses supported CLI flags (`--flag value` or `--flag=value`).
 */
export function parseCliArgs(argv: string[]): ParsedCliArgs {
  const parsed: ParsedCliArgs = {};

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) {
      continue;
    }

    const eqIdx = token.indexOf("=");
    const flag = eqIdx >= 0 ? token.slice(0, eqIdx) : token;
    const readValue = (): string => {
      if (eqIdx >= 0) {
        return token.slice(eqIdx + 1);
      }
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error(`Missing value for CLI flag ${flag}.`);
      }
      i += 1;
      return next;
    };

    switch (flag) {
      case "--api-key":
        parsed.apiKey = readValue();
        break;
      case "--server-id":
        parsed.serverId = readValue();
        break;
      case "--base-url":
        parsed.baseUrl = readValue();
        break;
      case "--config":
        parsed.configPath = readValue();
        break;
      case "--timeout":
        parsed.timeoutMs = parsePositiveTimeout(readValue(), "--timeout");
        break;
      default:
        break;
    }
  }

  return parsed;
}

function readConfigFile(filePath: string, required: boolean): RawConfigFile | null {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    if (required) {
      throw new Error(`Config file not found: ${resolved}`);
    }
    return null;
  }

  let rawText: string;
  try {
    rawText = fs.readFileSync(resolved, "utf8");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to read config file ${resolved}: ${message}`);
  }

  try {
    const data = JSON.parse(rawText) as unknown;
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new Error("Root JSON value must be an object.");
    }
    return data as RawConfigFile;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid JSON in config file ${resolved}: ${message}`);
  }
}

function readOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Loads configuration with precedence: CLI > env > config file > defaults.
 */
export function loadConfig(
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd()
): MinekuaiConfig {
  const cli = parseCliArgs(argv);

  const explicitConfigPath =
    cli.configPath ?? readOptionalString(env.MINEKUAI_CONFIG_PATH);
  const defaultConfigPath = path.join(cwd, "config.json");
  const configPathToUse = explicitConfigPath
    ? path.resolve(cwd, explicitConfigPath)
    : defaultConfigPath;

  const fileData = readConfigFile(configPathToUse, Boolean(explicitConfigPath));
  const usedConfigPath = fileData ? configPathToUse : undefined;

  const fileApiKey = readOptionalString(fileData?.apiKey);
  const fileServerId =
    readOptionalString(fileData?.serverId) ??
    readOptionalString(fileData?.defaultServerId);
  const fileBaseUrl = readOptionalString(fileData?.baseUrl);
  const fileTimeout =
    fileData?.timeoutMs !== undefined
      ? parsePositiveTimeout(fileData.timeoutMs, `config file ${configPathToUse}`)
      : undefined;

  const envApiKey = readOptionalString(env.MINEKUAI_API_KEY);
  const envServerId = readOptionalString(env.MINEKUAI_SERVER_ID);
  const envBaseUrl = readOptionalString(env.MINEKUAI_BASE_URL);
  const envTimeoutRaw = readOptionalString(env.MINEKUAI_TIMEOUT_MS);
  const envTimeout = envTimeoutRaw
    ? parsePositiveTimeout(envTimeoutRaw, "MINEKUAI_TIMEOUT_MS")
    : undefined;

  const apiKey = readOptionalString(cli.apiKey) ?? envApiKey ?? fileApiKey;
  const rawServerId = readOptionalString(cli.serverId) ?? envServerId ?? fileServerId;
  const serverId = rawServerId ? validateServerId(rawServerId) : undefined;
  const baseUrl = normalizeBaseUrl(
    readOptionalString(cli.baseUrl) ?? envBaseUrl ?? fileBaseUrl ?? DEFAULT_BASE_URL
  );
  const timeoutMs = cli.timeoutMs ?? envTimeout ?? fileTimeout ?? DEFAULT_TIMEOUT_MS;

  return {
    apiKey,
    serverId,
    baseUrl,
    timeoutMs,
    configPath: usedConfigPath,
  };
}

/**
 * Mutable in-memory configuration store supporting runtime overrides via `set_config`.
 */
export class ConfigStore {
  private current: MinekuaiConfig;

  constructor(initial: MinekuaiConfig) {
    this.current = {
      ...initial,
      baseUrl: normalizeBaseUrl(initial.baseUrl),
      serverId: initial.serverId ? validateServerId(initial.serverId) : undefined,
      apiKey: initial.apiKey?.trim() || undefined,
    };
  }

  get(): MinekuaiConfig {
    return { ...this.current };
  }

  update(
    patch: Partial<Pick<MinekuaiConfig, "apiKey" | "serverId" | "baseUrl" | "timeoutMs">>
  ): MinekuaiConfig {
    const next: MinekuaiConfig = { ...this.current };

    if (patch.apiKey !== undefined) {
      const trimmed = patch.apiKey.trim();
      next.apiKey = trimmed.length > 0 ? trimmed : undefined;
    }

    if (patch.serverId !== undefined) {
      const trimmed = patch.serverId.trim();
      next.serverId = trimmed.length > 0 ? validateServerId(trimmed) : undefined;
    }

    if (patch.baseUrl !== undefined) {
      next.baseUrl = normalizeBaseUrl(patch.baseUrl);
    }

    if (patch.timeoutMs !== undefined) {
      next.timeoutMs = parsePositiveTimeout(patch.timeoutMs, "set_config.timeout_ms");
    }

    this.current = next;
    return this.get();
  }

  getPublicSnapshot(): PublicConfigSnapshot {
    return {
      baseUrl: this.current.baseUrl,
      defaultServerId: this.current.serverId ?? null,
      apiKeyConfigured: Boolean(this.current.apiKey),
      apiKeyMasked: maskApiKey(this.current.apiKey),
      timeoutMs: this.current.timeoutMs,
      configPath: this.current.configPath ?? null,
    };
  }
}
