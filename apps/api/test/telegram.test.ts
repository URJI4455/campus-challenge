import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";

process.env.NODE_ENV = "test";
process.env.DATABASE_URL = "postgresql://unused:unused@localhost/unused";
process.env.TELEGRAM_BOT_TOKEN = "test-bot-token";
const { verifyTelegramInitData } = await import("../src/telegram.js");

function signedInitData(authDate: number) {
  const params = new URLSearchParams({
    auth_date: String(authDate),
    query_id: "test-query",
    user: JSON.stringify({ id: 12345, first_name: "Test", username: "test_user" })
  });
  const checkString = [...params.entries()].sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`).join("\n");
  const secret = createHmac("sha256", "WebAppData").update("test-bot-token").digest();
  params.set("hash", createHmac("sha256", secret).update(checkString).digest("hex"));
  return params.toString();
}

test("Telegram initData signature and freshness are verified before trusting user ID", () => {
  const now = Date.now();
  assert.equal(verifyTelegramInitData(signedInitData(Math.floor(now / 1000)), now).id, 12345);
  assert.throws(() => verifyTelegramInitData(signedInitData(Math.floor(now / 1000) - 3601), now), /expired/);
  const tampered = new URLSearchParams(signedInitData(Math.floor(now / 1000)));
  tampered.set("user", JSON.stringify({ id: 99999 }));
  assert.throws(() => verifyTelegramInitData(tampered.toString(), now), /signature/);
  const malformedHash = new URLSearchParams(signedInitData(Math.floor(now / 1000)));
  malformedHash.set("hash", `${malformedHash.get("hash")}not-hex`);
  assert.throws(() => verifyTelegramInitData(malformedHash.toString(), now), /Invalid Telegram authorization data/);
});
