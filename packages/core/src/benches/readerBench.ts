import { fastestTest } from "../util/benchRepeat";
import type { FrameworkInfo } from "../util/frameworkTypes";
import type { PerfResultCallback } from "../util/perfLogging";
import type { ReactiveFramework } from "../util/reactiveFramework";

type Workload = {
  update(): void;
  verify(): void;
};

// Report milliseconds per 1,000 updates. Calibrate outside the five measured
// samples so that even writes to a source with no readers exceed timer noise.
async function measure(workload: Workload): Promise<number> {
  const run = (count: number) => {
    for (let i = 0; i < count; i++) workload.update();
  };
  for (let i = 0; i < 40; i++) {
    workload.update();
    workload.verify();
  }
  let count = 64;
  while (true) {
    const start = performance.now();
    run(count);
    if (performance.now() - start >= 20) break;
    count *= 2;
  }
  const { time } = await fastestTest(5, () => run(count));
  workload.verify();
  return (time * 1000) / count;
}

function check(actual: number, expected: number) {
  if (actual !== expected)
    throw new Error(`Expected ${expected}, got ${actual}`);
}

export async function readerBench(
  frameworks: FrameworkInfo[],
  log: PerfResultCallback,
) {
  for (const { framework } of frameworks) {
    for (const count of [0, 100, 1000]) {
      const detached = afterDisposal(framework, count);
      if (detached) {
        log({
          framework: framework.name,
          test: `write after disposing ${count} effects`,
          time: await measure(detached),
        });
      } else {
        console.warn(
          `${framework.name}: cleanup left effects active; skipping the disposal timing`,
        );
      }
      const unobserved = framework.withBuild(() =>
        previouslyRead(framework, count),
      );
      try {
        framework.withBatch(() => {});
        log({
          framework: framework.name,
          test: `write with ${count} unobserved computeds`,
          time: await measure(unobserved),
        });
        unobserved.checkLastItem();
      } finally {
        framework.cleanup();
      }
    }
    for (const count of [1, 100, 1000]) {
      for (const local of [false, true]) {
        const workload = framework.withBuild(() =>
          projectedField(framework, count, local),
        );
        try {
          framework.withBatch(() => {});
          const test = `projected field, ${count} ${count === 1 ? "reader" : "readers"}${local ? " + local writes" : ""}`;
          log({
            framework: framework.name,
            test,
            time: await measure(workload),
          });
        } finally {
          framework.cleanup();
        }
      }
    }
  }
}

function afterDisposal(
  fw: ReactiveFramework,
  count: number,
): Workload | undefined {
  const source = fw.signal(0);
  let calls = 0;
  fw.withBuild(() => {
    for (let i = 0; i < count; i++) {
      fw.effect(() => {
        source.read();
        calls++;
      });
    }
  });
  fw.withBatch(() => {});
  check(calls, count);
  fw.cleanup();
  let value = 0;
  const update = () => fw.withBatch(() => source.write(++value));
  update();
  if (calls !== count) return undefined;
  return {
    update,
    verify() {
      check(calls, count);
      check(source.read(), value);
    },
  };
}

function previouslyRead(fw: ReactiveFramework, count: number) {
  const source = fw.signal(0);
  const items = Array.from({ length: count }, () =>
    fw.computed(() => source.read()),
  );
  for (const item of items) check(item.read(), 0);
  let observed = -1,
    value = 0;
  fw.effect(() => {
    observed = source.read();
  });
  return {
    update() {
      fw.withBatch(() => source.write(++value));
    },
    verify() {
      check(observed, value);
    },
    // Keep the handles reachable for the entire measurement without reading them.
    checkLastItem() {
      if (items.length) check(items[items.length - 1].read(), value);
    },
  };
}

function projectedField(
  fw: ReactiveFramework,
  count: number,
  local: boolean,
): Workload {
  const record = fw.signal({ selected: 0, revision: 0 });
  const field = fw.computed(() => record.read().selected);
  const locals = local ? Array.from({ length: count }, () => fw.signal(0)) : [];
  const outputs = Array<number>(count).fill(-1);
  for (let i = 0; i < count; i++) {
    const input = locals[i];
    fw.effect(() => {
      outputs[i] = field.read() + (input ? input.read() : 0);
    });
  }
  let steps = 0,
    revision = 0,
    localWrites = 0;
  return {
    update() {
      steps++;
      if (local && steps % 2 === 0) {
        const index = localWrites++ % count;
        fw.withBatch(() => locals[index].write(localWrites));
      } else {
        revision++;
        fw.withBatch(() =>
          record.write({ selected: Math.floor(revision / 20), revision }),
        );
      }
    },
    verify() {
      for (let i = 0; i < count; i++) {
        // Local writes visit readers round-robin, starting with value 1 at reader 0.
        const lastLocal =
          localWrites <= i ? 0 : localWrites - ((localWrites - 1 - i) % count);
        check(outputs[i], Math.floor(revision / 20) + lastLocal);
      }
    },
  };
}
