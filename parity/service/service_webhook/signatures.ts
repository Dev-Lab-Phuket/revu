import { createHmac } from "node:crypto";

const event = (pr: number, id: number) => ({ action: "created", repository: { full_name: "OWNER/REPO" }, installation: { id: 7 }, issue: { number: pr, pull_request: {} }, comment: { id, created_at: "2026-12-16T12:00:00Z", body: "@revu review", user: { login: "author", type: "User" } } });
const wrong = event(1, 2);
wrong.installation.id = 12;
const bot = event(1, 2);
bot.comment.user.type = "Bot";
const deleted = { ...event(1, 2), action: "deleted" };
const bodies = ["[", "{}", ...[event(1, 2), event(1, 3), event(2, 4), event(3, 5), wrong, bot, deleted].map(value => JSON.stringify(value))];
const signs = (body: string) => `sha256=${createHmac("sha256", "offline-fixture").update(body).digest("hex")}`;
const vectors = { bodies: Object.fromEntries(bodies.map(body => [body, signs(body)])), exact_cap: signs("{}" + " ".repeat(1_048_574)) };
await Bun.write(new URL("./expected/signatures.json", import.meta.url), JSON.stringify(vectors, null, 2) + "\n");
