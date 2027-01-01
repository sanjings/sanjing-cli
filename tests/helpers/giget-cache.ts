import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";

/** giget 实际使用的缓存根目录（giget 自己的 cacheDirectory 实现）：Windows 固定在系统临时目录，其余跟随 XDG_CACHE_HOME。 */
export function gigetCacheRoot(xdgCacheHome: string): string {
  return process.platform === "win32" ? join(tmpdir(), "giget") : join(xdgCacheHome, "giget");
}

function tarHeader(name: string, size: number): Buffer {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, 100, "utf8");
  header.write("0000644\0", 100, 8, "ascii");
  header.write("0000000\0", 108, 8, "ascii");
  header.write("0000000\0", 116, 8, "ascii");
  header.write(`${size.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
  header.write("00000000000\0", 136, 12, "ascii");
  header.fill(0x20, 148, 156);
  header.write("0", 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return header;
}

/** 用纯 JS 构造 giget 能解包的 .tar.gz（顶层目录会被 giget 去掉，与 GitHub tarball 结构一致）。 */
export function buildTemplateTarball(files: Record<string, string>): Buffer {
  const chunks: Buffer[] = [];
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content, "utf8");
    chunks.push(tarHeader(`template-root/${name}`, data.length));
    chunks.push(data);
    const padding = (512 - (data.length % 512)) % 512;
    if (padding > 0) chunks.push(Buffer.alloc(padding, 0));
  }
  chunks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(chunks));
}

/** 把模板写进 giget 的 github provider 缓存，返回缓存文件与所在仓库目录（用于清理）。 */
export function writeCachedGithubTemplate(
  cacheRoot: string,
  repo: string,
  ref: string,
  files: Record<string, string>,
): { file: string; dir: string } {
  const dir = join(cacheRoot, "github", repo.replace("/", "-"));
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${ref}.tar.gz`);
  mkdirSync(dirname(file), { recursive: true });
  const tarball = buildTemplateTarball(files);
  writeFileSync(file, tarball);
  const hash = createHash("sha256").update(tarball).digest("hex");
  const sidecar = JSON.stringify(
    {
      version: 1,
      provider: "github",
      baseUrl: "https://api.github.com",
      repo,
      ref,
      subdir: "/",
      source: `github:${repo}#${ref}`,
      sha256: hash,
      size: tarball.length,
    },
    null,
    2,
  );
  writeFileSync(`${file}.meta.json`, sidecar, "utf8");
  writeFileSync(`${file}.json`, sidecar, "utf8");
  return { file, dir };
}

export function templateFiles(marker: string): Record<string, string> {
  return {
    "package.json": `${JSON.stringify({ name: "template-placeholder", version: "0.1.0" }, null, 2)}\n`,
    "README.md": `# {{projectName}}\n\nMarker: ${marker}\n`,
    "src/main.ts": `export const marker = "${marker}";\n`,
  };
}
