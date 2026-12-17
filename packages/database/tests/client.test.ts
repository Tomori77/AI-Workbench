import { describe, expect, it } from "vitest";
import { createDatabaseClient } from "../src/client.js";

describe("createDatabaseClient", () => {
  it("creates a lazy pool-backed client and closes cleanly", async () => {
    const client = createDatabaseClient({
      connectionString: "postgresql://ai_os:secret@localhost:5432/ai_os",
      maxConnections: 3,
    });

    expect(typeof client.checkConnection).toBe("function");
    expect(typeof client.db.select).toBe("function");
    expect(client.pool.totalCount).toBe(0);
    expect(client.pool.options.max).toBe(3);

    await client.close();
    expect(client.pool.ended).toBe(true);
  });
});
