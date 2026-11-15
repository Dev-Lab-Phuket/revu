// Child fixture for the real-terminal startup regression; no state or config access.
import { runTuiApp } from "../src/tui/app.ts";
import { loadTheme } from "../src/tui/theme.ts";

await runTuiApp({
  dashboard: { runs: [], learningCounts: {}, doctorSummary: "STARTUP_RENDERED" },
  theme: await loadTheme({ name: "monochrome" }),
  callbacks: {
    onOpenRun: async (runId: string) => {
      throw new Error(`Unexpected run selection in empty dashboard: ${runId}`);
    },
  },
});
