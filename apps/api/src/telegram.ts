import { createHmac, timingSafeEqual } from "node:crypto";
import { config } from "./config.js";

export interface TelegramIdentity {
  id: number;
  username?: string;
  first_name?: string;
  last_name?: string;
}

export function verifyTelegramInitData(initData: string, now = Date.now()): TelegramIdentity {
  if (!config.TELEGRAM_BOT_TOKEN) throw new Error("Telegram authentication is not configured");
  const params = new URLSearchParams(initData);
  const receivedHash = params.get("hash");
  const authDate = Number(params.get("auth_date"));
  if (!receivedHash || !/^[0-9a-f]{64}$/i.test(receivedHash) || !Number.isInteger(authDate)) {
    throw new Error("Invalid Telegram authorization data");
  }
  const ageSeconds = Math.floor(now / 1000) - authDate;
  if (ageSeconds < -30 || ageSeconds > 3600) throw new Error("Telegram authorization data has expired");
  params.delete("hash");
  const dataCheckString = [...params.entries()].sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`).join("\n");
  const secretKey = createHmac("sha256", "WebAppData").update(config.TELEGRAM_BOT_TOKEN).digest();
  const expected = createHmac("sha256", secretKey).update(dataCheckString).digest("hex");
  const actualBuffer = Buffer.from(receivedHash, "hex");
  const expectedBuffer = Buffer.from(expected, "hex");
  if (actualBuffer.length !== expectedBuffer.length || !timingSafeEqual(actualBuffer, expectedBuffer)) {
    throw new Error("Invalid Telegram authorization signature");
  }
  const userText = params.get("user");
  if (!userText) throw new Error("Telegram user is missing from authorization data");
  const user = JSON.parse(userText) as TelegramIdentity;
  if (!Number.isSafeInteger(user.id) || user.id <= 0) throw new Error("Invalid Telegram user");
  return user;
}

export async function telegramApi<T>(method: string, body: Record<string, unknown>): Promise<T> {
  if (!config.TELEGRAM_BOT_TOKEN) throw new Error("Telegram bot is not configured");
  const response = await fetch(`https://api.telegram.org/bot${config.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000)
  });
  const result = await response.json() as { ok: boolean; result?: T; description?: string };
  if (!response.ok || !result.ok) throw new Error(`Telegram ${method} failed: ${result.description ?? response.statusText}`);
  return result.result as T;
}

export async function checkChannelMembership(userId: number): Promise<boolean> {
  const member = await telegramApi<{ status: string; is_member?: boolean }>("getChatMember", {
    chat_id: config.TELEGRAM_CHANNEL_ID,
    user_id: userId
  });
  return ["member", "administrator", "creator"].includes(member.status) ||
    (member.status === "restricted" && member.is_member === true);
}

export async function sendEntryConfirmation(chatId: number, entryCode: string): Promise<void> {
  const text = `✅ Your entry has been submitted successfully!\n\nThank you for participating in the Campus 300 ETB Challenge.\n\nYour Entry ID: ${entryCode}\n\nYour answers have been recorded successfully.\n\nYou cannot submit another entry using this Telegram account.\n\nStay connected to the official Campus Telegram channel for the results and relaunch announcement.`;
  await telegramApi("sendMessage", { chat_id: chatId, text });
}

