/**
 * `s-cli doctor` 子命令入口：创建真实探针 → 运行检查 → 打印结果。
 *
 * 退出码交给调用方（index.ts）根据 report.ok 设置，方便单测直接调用本函数。
 */
import { collectEnvSecrets, redactSecrets } from "./utils/auth.js";
import type { DoctorProbes, DoctorReport } from "./utils/doctor.js";
import { createDefaultProbes, printDoctorReport, runDoctorChecks } from "./utils/doctor.js";

export async function runDoctorCommand(probes: DoctorProbes = createDefaultProbes(), json = false): Promise<DoctorReport> {
  const report = await runDoctorChecks(probes);
  if (json) {
    const secrets = collectEnvSecrets(probes.env ?? process.env);
    console.log(redactSecrets(JSON.stringify(report, null, 2), secrets, probes.env ?? process.env));
  } else {
    printDoctorReport(report);
  }
  return report;
}
