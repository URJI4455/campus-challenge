import "dotenv/config";
import { z } from "zod";

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z.string().min(1),
  TELEGRAM_BOT_TOKEN: z.string().default(""),
  TELEGRAM_BOT_USERNAME: z.string().default(""),
  TELEGRAM_CHANNEL_ID: z.string().default(""),
  TELEGRAM_CHANNEL_URL: z.string().url().default("https://t.me/campus_urh"),
  TELEGRAM_WEBHOOK_SECRET: z.string().default(""),
  TELEGRAM_ADMIN_IDS: z.string().default(""),
  MINI_APP_URL: z.string().url().default("http://localhost:5173"),
  APP_TIMEZONE: z.string().min(1).default("Africa/Addis_Ababa"),
  SESSION_SECRET: z.string().min(32).default("development-only-change-this-secret"),
  PUBLIC_APP_URL: z.string().url().default("http://localhost:5173")
}).superRefine((env, context) => {
  if (env.NODE_ENV === "production" &&
      (env.SESSION_SECRET === "development-only-change-this-secret" || env.SESSION_SECRET.includes("replace-with"))) {
    context.addIssue({ code: "custom", path: ["SESSION_SECRET"], message: "Set a unique production SESSION_SECRET" });
  }
  try {
    new Intl.DateTimeFormat("en", { timeZone: env.APP_TIMEZONE });
  } catch {
    context.addIssue({ code: "custom", path: ["APP_TIMEZONE"], message: "Set a valid IANA time zone" });
  }
});

export const config = envSchema.parse(process.env);
export const adminIds = new Set(
  config.TELEGRAM_ADMIN_IDS.split(",").map((id) => id.trim()).filter((id) => /^\d+$/.test(id))
);
