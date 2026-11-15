import { isIP } from "node:net";

export class WebhookStartupRefusal extends Error {
  readonly exitCode = 2;
}

/** Parse without URL normalization (which can disguise wildcard or numeric hosts). */
export function parseWebhookListen(listen: string): { hostname: string; port: number } {
  const match = /^(?:\[([^\]]+)\]|([^:\s]+)):(\d+)$/.exec(listen);
  if (!match)
    throw new WebhookStartupRefusal("invalid webhook listen: expected loopback-host:port (IPv6: [::1]:port)");
  const hostname = match[1] ?? match[2] ?? "";
  const port = Number(match[3]);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535)
    throw new WebhookStartupRefusal("invalid webhook listen port: expected 1–65535");
  const loopback =
    hostname === "localhost" ||
    hostname === "::1" ||
    (isIP(hostname) === 4 && hostname.split(".")[0] === "127");
  if (!loopback)
    throw new WebhookStartupRefusal("webhook listen must bind loopback only (127.0.0.0/8, ::1 or localhost)");
  return { hostname, port };
}

export type WebhookMode = "receive-only" | "ack-only" | "execute";

export function validateWebhookMode(options: { ackOnly?: boolean; execute?: boolean }): WebhookMode {
  if (options.ackOnly && options.execute)
    throw new WebhookStartupRefusal("--ack-only and --execute are mutually exclusive");
  return options.execute ? "execute" : options.ackOnly ? "ack-only" : "receive-only";
}

export function validateWebhookOptions(options: { listen: string; ackOnly?: boolean; execute?: boolean }) {
  validateWebhookMode(options);
  return parseWebhookListen(options.listen);
}
