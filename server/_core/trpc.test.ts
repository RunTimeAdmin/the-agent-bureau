import { TRPCError } from "@trpc/server";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CLOSED_FOR_TODAY } from "../game";
import type { TrpcContext } from "./context";
import { publicProcedure, router } from "./trpc";

const testRouter = router({
  closed: publicProcedure.query(() => {
    throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: CLOSED_FOR_TODAY });
  }),
  broken: publicProcedure.query(() => {
    throw new Error("Failed query: select `passwordHash` from `operators`");
  }),
});

// The message a client is sent, through the same tRPC request handling the server uses.
async function messageFor(path: "closed" | "broken"): Promise<string> {
  const res = await fetchRequestHandler({
    endpoint: "/api/trpc",
    req: new Request(`http://localhost/api/trpc/${path}`),
    router: testRouter,
    createContext: () => ({ isOperator: false }) as TrpcContext,
  });
  const body = await res.json();
  return (body.error.json ?? body.error).message;
}

describe("the tRPC error formatter", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("in production, keeps a deliberate error's message and masks an unexpected one", async () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(await messageFor("closed")).toBe(CLOSED_FOR_TODAY);
    expect(await messageFor("broken")).toBe("Something went wrong. Please try again.");
  });

  it("in development, shows both", async () => {
    vi.stubEnv("NODE_ENV", "development");
    expect(await messageFor("closed")).toBe(CLOSED_FOR_TODAY);
    expect(await messageFor("broken")).toMatch(/^Failed query/);
  });
});
