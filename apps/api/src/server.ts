import { buildApp } from "./app.js";
import { config } from "./config.js";
import { pool } from "./db.js";

const app = await buildApp();
const campaignTimer = setInterval(() => {
  void pool.query("SELECT id FROM campaigns WHERE id = 1").then(async (result) => {
    if (result.rowCount) await app.inject({ method: "GET", url: "/api/campaign" });
  }).catch((error: unknown) => app.log.error(error, "Campaign transition check failed"));
}, 15_000);
const close = async () => {
  clearInterval(campaignTimer);
  await app.close();
  await pool.end();
  process.exit(0);
};
process.once("SIGINT", close);
process.once("SIGTERM", close);
await app.listen({ port: config.PORT, host: "0.0.0.0" });
