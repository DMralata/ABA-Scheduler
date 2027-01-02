// Starts an in-memory Postgres (PGlite) that speaks the Postgres wire protocol,
// so Prisma connects to it exactly as it would to Supabase, then pushes the
// Prisma schema into it. Torn down when the run ends; nothing is persisted.

import { execFile } from "child_process";
import { promisify } from "util";
import { createServer } from "net";
import type { GlobalSetupContext } from "vitest/node";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

export default async function setup({ provide }: GlobalSetupContext) {
  const db = await PGlite.create();
  const port = await freePort();
  const server = new PGLiteSocketServer({ db, port, host: "127.0.0.1" });
  await server.start();

  // PGlite serves one connection at a time and keeps one backend session across
  // reconnects, so prepared statements are turned off (pgbouncer=true).
  const url = `postgresql://postgres:postgres@127.0.0.1:${port}/postgres?sslmode=disable&connection_limit=1&pool_timeout=60&pgbouncer=true`;
  // Async on purpose: the database runs in this process, so a blocking call
  // would stop it from answering Prisma.
  await promisify(execFile)("npx", ["prisma", "db", "push", "--skip-generate", "--accept-data-loss"], {
    env: { ...process.env, DATABASE_URL: url, DIRECT_URL: url },
  });
  provide("databaseUrl", url);

  return async () => {
    await server.stop();
    await db.close();
  };
}

declare module "vitest" {
  export interface ProvidedContext {
    databaseUrl: string;
  }
}
