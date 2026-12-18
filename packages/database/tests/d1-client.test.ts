import { describe, expect, it, vi } from "vitest";
import { createD1Client } from "../src/d1/client.js";

function statementWithFirst(first: () => Promise<unknown>) {
  const statement = {
    bind() {
      return statement;
    },
    first,
    run: async () => ({}),
    all: async () => ({ results: [] }),
  };
  return statement;
}

describe("createD1Client", () => {
  it("runs a lightweight round-trip query to check the binding", async () => {
    const first = vi.fn(async () => ({ "1": 1 }));
    const prepare = vi.fn(() => statementWithFirst(first));

    const client = createD1Client({ prepare });
    await client.checkConnection();

    expect(prepare).toHaveBeenCalledWith("SELECT 1");
    expect(first).toHaveBeenCalledTimes(1);
  });

  it("propagates D1 query failures so health can report degraded", async () => {
    const client = createD1Client({
      prepare: () =>
        statementWithFirst(async () => {
          throw new Error("D1 unavailable");
        }),
    });

    await expect(client.checkConnection()).rejects.toThrow("D1 unavailable");
  });

  it("fails the connection check when the binding is missing", async () => {
    const client = createD1Client(undefined);

    await expect(client.checkConnection()).rejects.toThrow("D1 binding is not configured");
  });
});
