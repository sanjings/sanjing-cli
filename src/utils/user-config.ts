/**
 * 本机用户配置：跨平台配置目录 + `config.json` 读写。
 *
 * 目录优先级：
 * 1. `SANJING_CLI_CONFIG_DIR`（单测用它隔离，避免污染真实用户目录）；
 * 2. Windows：`%APPDATA%/sanjing-cli`；
 * 3. 其它系统：`~/.sanjing-cli`。
 *
 * 配置里目前只有两块：`registry.url`（远端清单地址）与 `templates`（本地自定义模板）。
 * 读文件时做的是「严格但面向用户」的校验：JSON 坏在哪就报哪，不静默吞掉。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { parseTemplateList, type TemplateEntry } from "./template-schema.js";

/** 配置目录覆盖变量；单测通过它把读写都挪到临时目录。 */
export const CONFIG_DIR_ENV = "SANJING_CLI_CONFIG_DIR";

/** 远端清单地址的直接覆盖变量，优先级高于配置文件里的 `registry.url`。 */
export const REGISTRY_ENV = "SANJING_CLI_REGISTRY";

export interface UserConfig {
  registry: { url?: string };
  templates: TemplateEntry[];
}

export function getConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env[CONFIG_DIR_ENV]?.trim();
  if (override) return override;

  if (process.platform === "win32") {
    const appData = env.APPDATA?.trim();
    if (appData) return join(appData, "sanjing-cli");
  }

  return join(env.HOME?.trim() || env.USERPROFILE?.trim() || homedir(), ".sanjing-cli");
}

export function getConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(getConfigDir(env), "config.json");
}

export function getRegistryCachePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(getConfigDir(env), "registry-cache.json");
}

export function createDefaultConfig(): UserConfig {
  return { registry: {}, templates: [] };
}

/**
 * 读配置。文件不存在视为「还没配置过」，返回空配置；
 * 文件存在但内容不合法则抛错（模板增删改会直接暴露给用户）。
 */
export function readUserConfig(env: NodeJS.ProcessEnv = process.env): UserConfig {
  const path = getConfigPath(env);
  if (!existsSync(path)) return createDefaultConfig();

  const text = readFileSync(path, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid config file ${path}: ${detail}`);
  }

  return parseUserConfig(parsed, `config file ${path}`);
}

export function writeUserConfig(config: UserConfig, env: NodeJS.ProcessEnv = process.env): void {
  const path = getConfigPath(env);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

/** 校验配置对象形状；`label` 用于错误信息定位（文件路径或单测里的别名）。 */
export function parseUserConfig(raw: unknown, label = "config"): UserConfig {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`Invalid ${label}: expected a JSON object`);
  }

  const record = raw as Record<string, unknown>;
  const config = createDefaultConfig();

  if (record.registry !== undefined) {
    if (typeof record.registry !== "object" || record.registry === null || Array.isArray(record.registry)) {
      throw new Error(`Invalid ${label}: "registry" must be an object`);
    }
    const url = (record.registry as Record<string, unknown>).url;
    if (url !== undefined) {
      if (typeof url !== "string") {
        throw new Error(`Invalid ${label}: "registry.url" must be a string`);
      }
      const trimmed = url.trim();
      if (trimmed) config.registry.url = trimmed;
    }
  }

  if (record.templates !== undefined) {
    config.templates = parseTemplateList(record.templates, `${label}: templates`);
  }

  return config;
}
