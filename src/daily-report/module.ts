// ExecutorModule binding for the platform-wide daily AI report (docs/daily-report.md).
import type { ExecutorModule } from '../executor-module.ts';
import { dailyReportHttp } from './http.ts';
import { DAILY_REPORT_TICK_MS, type DailyReportService } from './service.ts';

export function dailyReportModule(
  service: DailyReportService,
  log: (line: string) => void = line => process.stderr.write(`${line}\n`),
): ExecutorModule {
  return {
    http: dailyReportHttp(service),
    run(context) {
      return (async () => {
        while (!context.stopped()) {
          try { await service.tick(); }
          catch (error) { log(`AI 每日汇报调度循环出错：${error instanceof Error ? error.message : String(error)}`); }
          await context.pause(DAILY_REPORT_TICK_MS);
        }
      })();
    },
    beginStop() {
      service.abort();
    },
  };
}
