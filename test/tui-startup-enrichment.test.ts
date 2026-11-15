import { expect, test } from "bun:test";
import { runTuiCommand } from "../src/cli/tui.ts";
import type { DashboardModel } from "../src/tui/app.ts";
import type { Theme, ThemePicker } from "../src/tui/theme.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
const launch = { theme: {} as Theme, themePicker: {} as ThemePicker };
const state = { listRuns: () => [], listOutputEvents: () => [], close() {} };

test("dashboard renders before loaders start, enriches independently and never repeats on polls", async () => {
  const learning = deferred<Record<string, number>>();
  const doctor = deferred<string>();
  let learningCalls = 0;
  let doctorCalls = 0;
  let tick = () => {};
  const updates: DashboardModel[] = [];
  await runTuiCommand({
    ...launch,
    state,
    doctorSummary: "doctor: no data",
    loadLearningCounts: () => {
      learningCalls++;
      return learning.promise;
    },
    loadDoctorSummary: () => {
      doctorCalls++;
      return doctor.promise;
    },
    setInterval: ((callback: () => void) => {
      tick = callback;
      return 1;
    }) as unknown as typeof setInterval,
    clearInterval: (() => {}) as typeof clearInterval,
    runApp: async ({ dashboard, callbacks }) => {
      expect(dashboard.doctorSummary).toBe("doctor: no data");
      const stop = callbacks.onSubscribeDashboard?.(
        (value) => updates.push(value),
        () => {},
      );
      expect(learningCalls + doctorCalls).toBe(0);
      expect(updates[0]?.learningCounts).toEqual({});
      await Bun.sleep(10);
      expect([learningCalls, doctorCalls]).toEqual([1, 1]);
      learning.resolve({ "owner/repo": 3 });
      await Bun.sleep(0);
      expect(updates.at(-1)?.learningCounts).toEqual({ "owner/repo": 3 });
      expect(updates.at(-1)?.doctorSummary).toBe("doctor: no data");
      doctor.resolve("doctor: 2 issues");
      await Bun.sleep(0);
      tick();
      tick();
      expect(updates.at(-1)?.doctorSummary).toBe("doctor: 2 issues");
      expect([learningCalls, doctorCalls]).toEqual([1, 1]);
      stop?.();
    },
  });
});

test("loader rejection degrades and late settlements after quit cannot update or read state", async () => {
  const doctor = deferred<string>();
  const learning = deferred<Record<string, number>>();
  let reads = 0;
  const updates: DashboardModel[] = [];
  await runTuiCommand({
    ...launch,
    state: {
      ...state,
      listRuns: () => {
        reads++;
        return [];
      },
    },
    loadLearningCounts: () => learning.promise,
    loadDoctorSummary: () => doctor.promise,
    runApp: async ({ callbacks }) => {
      const stop = callbacks.onSubscribeDashboard?.(
        (value) => updates.push(value),
        () => {},
      );
      await Bun.sleep(10);
      doctor.reject(new Error("private diagnostic"));
      await Bun.sleep(0);
      expect(updates.at(-1)?.doctorSummary).toBe("doctor unavailable");
      callbacks.onQuit?.();
      stop?.();
    },
  });
  const before = [reads, updates.length];
  learning.reject(new Error("late failure"));
  await Bun.sleep(10);
  expect([reads, updates.length]).toEqual(before);
});

test("quitting before deferred startup does not start loaders or wait for them", async () => {
  let calls = 0;
  await runTuiCommand({
    ...launch,
    state,
    loadDoctorSummary: () => {
      calls++;
      return new Promise(() => {});
    },
    runApp: async ({ callbacks }) => {
      const stop = callbacks.onSubscribeDashboard?.(
        () => {},
        () => {},
      );
      callbacks.onQuit?.();
      stop?.();
    },
  });
  await Bun.sleep(10);
  expect(calls).toBe(0);
});

test("quit does not await started loaders and ignores late successful results", async () => {
  const doctor = deferred<string>();
  const learning = deferred<Record<string, number>>();
  const updates: DashboardModel[] = [];
  await runTuiCommand({
    ...launch,
    state,
    loadDoctorSummary: () => doctor.promise,
    loadLearningCounts: () => learning.promise,
    runApp: async ({ callbacks }) => {
      const stop = callbacks.onSubscribeDashboard?.(
        (value) => updates.push(value),
        () => {},
      );
      await Bun.sleep(10);
      callbacks.onQuit?.();
      stop?.();
    },
  });
  const count = updates.length;
  doctor.resolve("doctor: ok");
  learning.resolve({ late: 10 });
  await Bun.sleep(0);
  expect(updates).toHaveLength(count);
});
