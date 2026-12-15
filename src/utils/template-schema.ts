/**
 * 模板条目的公共 schema：内置外（本地自定义 / 远端清单 / 缓存）的模板都走这一套校验。
 *
 * 远端 JSON 和用户配置都是「不可信输入」：字段类型不对时宁可给出带位置的错误并整体拒绝，
 * 也不要带着半截数据继续跑。所有错误信息都带 `where` 前缀，方便用户直接定位坏字段。
 */

/** 一条模板定义。`protocol` 预留给清单作者标注来源类型（如 github / gitlab）。 */
export interface TemplateEntry {
  name: string;
  source: string;
  description?: string;
  tags?: string[];
  protocol?: string;
}

/** 解析单条模板；`where` 会出现在错误信息里，例如 `registry: templates[2]`。 */
export function parseTemplateEntry(raw: unknown, where: string): TemplateEntry {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`${where}: expected an object`);
  }

  const record = raw as Record<string, unknown>;
  const entry: TemplateEntry = {
    name: requireString(record.name, `${where}.name`),
    source: requireString(record.source, `${where}.source`),
  };

  const description = optionalString(record.description, `${where}.description`);
  if (description !== undefined) entry.description = description;

  const tags = optionalStringArray(record.tags, `${where}.tags`);
  if (tags !== undefined) entry.tags = tags;

  const protocol = optionalString(record.protocol, `${where}.protocol`);
  if (protocol !== undefined) entry.protocol = protocol;

  return entry;
}

/**
 * 解析一组模板。
 *
 * 同名模板会让「按名字选模板」变得有歧义，因此这里直接报错，而不是悄悄保留第一个；
 * 用户要覆盖内置模板时应该在本地自定义里用同名条目（catalog 的优先级负责覆盖）。
 */
export function parseTemplateList(raw: unknown, where: string): TemplateEntry[] {
  if (!Array.isArray(raw)) {
    throw new Error(`${where}: expected an array of templates`);
  }

  const seen = new Set<string>();
  return raw.map((item, index) => {
    const entry = parseTemplateEntry(item, `${where}[${index}]`);
    if (seen.has(entry.name)) {
      throw new Error(`${where}: duplicate template name "${entry.name}"`);
    }
    seen.add(entry.name);
    return entry;
  });
}

/**
 * 远端清单文档：既接受 `{ "templates": [...] }`，也接受裸数组；
 * 其它结构（比如误把某个模板对象当成整份清单）一律报错。
 */
export function parseRegistryDocument(raw: unknown): TemplateEntry[] {
  if (Array.isArray(raw)) {
    return parseTemplateList(raw, "registry");
  }

  if (typeof raw === "object" && raw !== null) {
    const record = raw as Record<string, unknown>;
    if (record.templates === undefined) {
      throw new Error('registry: expected an object with a "templates" array, or a bare array');
    }
    return parseTemplateList(record.templates, "registry: templates");
  }

  throw new Error('registry: expected an object with a "templates" array, or a bare array');
}

function requireString(value: unknown, where: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${where}: expected a non-empty string`);
  }
  return value.trim();
}

function optionalString(value: unknown, where: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new Error(`${where}: expected a string`);
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function optionalStringArray(value: unknown, where: string): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    throw new Error(`${where}: expected an array of strings`);
  }
  const tags = value.map((item, index) => requireString(item, `${where}[${index}]`));
  return tags.length ? tags : undefined;
}
