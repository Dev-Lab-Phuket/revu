import { expect, test } from "bun:test";
import {
  WebhookStartupRefusal,
  parseWebhookListen,
  validateWebhookOptions,
} from "../src/cli/webhook-options.ts";

for (const host of ["127.0.0.1", "127.5.2.3", "127.255.255.255", "localhost", "[::1]"]) {
  test(`accepts loopback ${host}`, () => {
    expect(parseWebhookListen(`${host}:8787`).port).toBe(8787);
    expect(parseWebhookListen(`${host}:1`).port).toBe(1);
    expect(parseWebhookListen(`${host}:65535`).port).toBe(65535);
  });
}
for (const listen of [
  "0.0.0.0:8787",
  "[::]:8787",
  "192.168.1.1:8787",
  "example.com:8787",
  "127.1:8787",
  "2130706433:8787",
  "127.0.0.1:0",
  "localhost:65536",
  "localhost:-1",
  "localhost:foo",
  "::1:8787",
  "",
  "http://localhost:8787",
  "localhost",
  "[::1",
  "localhost:1/path",
]) {
  test(`refuses invalid or public listen ${listen}`, () => {
    expect(() => parseWebhookListen(listen)).toThrow(WebhookStartupRefusal);
    try {
      parseWebhookListen(listen);
    } catch (error) {
      expect((error as WebhookStartupRefusal).exitCode).toBe(2);
    }
  });
}
test("explicit modes are individually valid and mutually exclusive", () => {
  for (const mode of ["ackOnly", "execute"] as const)
    expect(validateWebhookOptions({ listen: "127.0.0.1:8787", [mode]: true }).port).toBe(8787);
  expect(() => validateWebhookOptions({ listen: "127.0.0.1:8787", ackOnly: true, execute: true })).toThrow(
    "mutually exclusive",
  );
});
