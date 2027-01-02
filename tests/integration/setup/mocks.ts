// Runs before every integration test file. Points Prisma at the throwaway
// database and stands in for the pieces of Next.js / Supabase that only exist
// inside a running web server: the signed-in user, request cookies, and page
// cache revalidation. Everything else — server actions, validations, the
// scheduler, Prisma queries — is the real code.

import { afterAll, inject, vi } from "vitest";

process.env.DATABASE_URL = inject("databaseUrl");
process.env.NEXT_PUBLIC_SUPABASE_URL ??= "http://localhost";
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ??= "test";
// No Maps key: drive times fall back to coordinate estimates / the minimum gap.
delete process.env.GOOGLE_MAPS_API_KEY;
delete process.env.GOOGLE_MAPS_SERVER_KEY;

export const TEST_USER = { id: "00000000-0000-0000-0000-000000000001", email: "scheduler@test.local" };

const supabaseStub = { auth: { getUser: async () => ({ data: { user: TEST_USER }, error: null }) } };

vi.mock("next/cache", () => ({ revalidatePath: () => {}, revalidateTag: () => {}, unstable_cache: <T>(fn: T) => fn }));
vi.mock("next/headers", () => ({ cookies: async () => ({ getAll: () => [], get: () => undefined, set: () => {} }), headers: async () => new Headers() }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => supabaseStub }));
vi.mock("@supabase/ssr", () => ({ createServerClient: () => supabaseStub }));
// React's per-request cache() only exists in the server-components build.
vi.mock("react", async (importOriginal) => ({ ...(await importOriginal<typeof import("react")>()), cache: <T>(fn: T) => fn }));

afterAll(async () => {
  const { prisma } = await import("@/lib/prisma");
  await prisma.$disconnect();
});
