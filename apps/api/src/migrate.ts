import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pool, withTransaction } from "./db.js";

const migrationsPath = fileURLToPath(new URL("../migrations", import.meta.url));
const files = (await readdir(migrationsPath)).filter((name) => name.endsWith(".sql")).sort();

try {
  for (const filename of files) {
    await withTransaction(async (client) => {
      await client.query("CREATE TABLE IF NOT EXISTS schema_migrations (filename TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())");
      const alreadyApplied = await client.query("SELECT 1 FROM schema_migrations WHERE filename = $1", [filename]);
      if (alreadyApplied.rowCount) return;
      const sql = await readFile(path.join(migrationsPath, filename), "utf8");
      await client.query(sql);
      await client.query("INSERT INTO schema_migrations (filename) VALUES ($1)", [filename]);
    });
    console.log(`Applied ${filename}`);
  }
} finally {
  await pool.end();
}
