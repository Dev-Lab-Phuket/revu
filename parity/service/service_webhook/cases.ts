import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ServiceCase } from "../shared/case.ts";

function setup(listen: string, secret = false): ServiceCase["setup"] {
  return async ({ root, config }) => {
    const file = join(root, "synthetic-secret");
    if (secret) await writeFile(file, "fixture only\n", { mode: 0o600 });
    await writeFile(config, `[webhook]\nlisten = ${JSON.stringify(listen)}\nsecret_file = ${JSON.stringify(file)}\n`);
  };
}

export const cases: Record<string, ServiceCase> = {
  service_webhook_status_default: { args: ["webhook", "status"], status: 0 },
  service_webhook_status_text: { args: ["webhook", "status", "--output-format", "text"], status: 0 },
  service_webhook_status_invalid: { args: ["webhook", "status", "--output-format", "xml"], status: 1 },
  service_webhook_retry_invalid: { args: ["webhook", "retry", "o/..", "1", "2"], status: 1 },
  service_webhook_retry_missing: { args: ["webhook", "retry", "owner/repo", "1", "2"], status: 1 },
  service_webhook_serve_conflict: { args: ["webhook", "serve", "--ack-only", "--execute"], status: 2 },
  service_webhook_serve_nonloopback: { args: ["webhook", "serve"], status: 2, setup: setup("0.0.0.0:8787") },
  service_webhook_serve_invalid_listen: { args: ["webhook", "serve"], status: 2, setup: setup("missing-port") },
  service_webhook_serve_receive_auth: { args: ["webhook", "serve"], status: 2, setup: setup("127.0.0.2:8787", true) },
  service_webhook_serve_ack_auth: { args: ["webhook", "serve", "--ack-only"], status: 2, setup: setup("[::1]:8787") },
  service_webhook_serve_execute_auth: { args: ["webhook", "serve", "--execute"], status: 2, setup: setup("localhost:8787") },
};
