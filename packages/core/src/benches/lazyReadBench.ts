import { fastestTest } from "../util/benchRepeat";
import type { FrameworkInfo } from "../util/frameworkTypes";
import type { PerfResultCallback } from "../util/perfLogging";

const writesPerSample = 100_000;

export async function lazyReadBench(
  frameworkInfo: FrameworkInfo[],
  logPerfResult: PerfResultCallback,
) {
  for (const writesPerRead of [1, 100]) {
    for (const { framework } of frameworkInfo) {
      const { source, derived } = framework.withBuild(() => {
        const source = framework.signal(0);
        const derived = framework.computed(() => source.read() * 2);
        return { source, derived };
      });

      let value = 0;
      const readCount = writesPerSample / writesPerRead;
      const run = () => {
        const initialValue = value;
        let sum = 0;
        for (let read = 0; read < readCount; read++) {
          for (let write = 0; write < writesPerRead; write++) {
            const nextValue = ++value;
            framework.withBatch(() => source.write(nextValue));
          }
          sum += derived.read();
        }
        return { initialValue, sum };
      };

      try {
        run();
        run();
        run();
        const { time, result } = await fastestTest(5, run);
        const firstRead = result.initialValue + writesPerRead;
        const lastRead = result.initialValue + writesPerSample;
        const expected = readCount * (firstRead + lastRead);
        if (result.sum !== expected) {
          throw new Error(
            `${framework.name} got ${result.sum} instead of ${expected} reading at ${writesPerRead} writes per read`,
          );
        }
        logPerfResult({
          framework: framework.name,
          test: `lazyRead (${writesPerRead} writes/read)`,
          time,
        });
      } finally {
        framework.cleanup();
      }
    }
  }
}
