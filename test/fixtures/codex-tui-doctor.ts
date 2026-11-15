import type { DoctorDeps } from "../../src/cli/doctor.ts";
import { runDoctor as doctor } from "./codex-doctor-command.ts";
export async function runDoctor(deps: DoctorDeps) {
  if (process.env.REVU_TEST_DOCTOR_FAILURE) throw new Error("ordinary doctor failure");
  return doctor(deps);
}
