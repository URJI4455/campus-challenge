import pg from "pg";
import { config } from "./config.js";

function createPoolConfig(): pg.PoolConfig {
  let connectionString = config.DATABASE_URL;
  let ssl: pg.PoolConfig["ssl"];

  if (config.NODE_ENV === "production") {
    const caBase64 = process.env.DATABASE_SSL_CA_BASE64;
    if (!caBase64) {
      throw new Error("DATABASE_SSL_CA_BASE64 must be configured in production");
    }

    const ca = Buffer.from(caBase64, "base64").toString("utf8");
    if (!ca.includes("-----BEGIN CERTIFICATE-----") || !ca.includes("-----END CERTIFICATE-----")) {
      throw new Error("DATABASE_SSL_CA_BASE64 is not a valid PEM certificate");
    }

    // node-postgres lets SSL parameters in the connection string override
    // the explicit ssl object. Remove them so this CA remains authoritative.
    const databaseUrl = new URL(config.DATABASE_URL);
    for (const key of ["sslmode", "sslcert", "sslkey", "sslrootcert"]) {
      databaseUrl.searchParams.delete(key);
    }
    connectionString = databaseUrl.toString();

    ssl = {
      ca,
      rejectUnauthorized: true
    };
  }

  return {
    connectionString,
    max: 10,
    ssl
  };
}

export const pool = new pg.Pool(createPoolConfig());

export async function withTransaction<T>(run: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await run(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
