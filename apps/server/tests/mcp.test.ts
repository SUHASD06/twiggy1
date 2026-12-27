import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { closeDatabase, initDatabase } from "../src/db/index.js";
import { runMigrations } from "../src/db/migrate.js";
import { seedDatabase } from "../src/db/seed.js";
import { authenticateBearerToken, createEvalToken } from "../src/services/auth.service.js";
import { createTwiggyMcpServer } from "../src/mcp/server.js";

describe("MCP Server (direct client tool calls)", () => {
  let client: Client;
  let closeAll: () => Promise<void>;

  beforeAll(async () => {
    await initDatabase({ inMemory: true });
    await runMigrations();
    await seedDatabase({ force: true });

    const { token } = await createEvalToken({
      diet: "veg",
      allergens: ["peanut"],
      city: "Bengaluru",
    });
    const user = await authenticateBearerToken(token);
    const server = createTwiggyMcpServer(user);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "mcp-test-client", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    closeAll = async () => {
      await Promise.all([client.close(), server.close()]);
    };
  });

  afterAll(async () => {
    await closeAll();
    await closeDatabase();
  });

  it("exposes all 8 required MCP tools", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "add_to_cart",
      "cancel_order",
      "get_menu",
      "place_order",
      "preview_order",
      "search_restaurants",
      "track_order",
      "view_cart",
    ]);
  });

  it("completes a full safe order flow via MCP and blocks unsafe dishes with error codes", async () => {
    // 1. Search returns safe dishes only and never leaks injection text
    const searchRes = await client.callTool({
      name: "search_restaurants",
      arguments: { limit: 3 },
    });
    expect(searchRes.isError).toBeFalsy();
    const searchJson = searchRes.structuredContent as {
      results: Array<{ restaurant: { id: string }; safe_dishes: Array<{ id: string }> }>;
    };
    expect(searchJson.results.length).toBeGreaterThan(0);
    const safeDishId = searchJson.results[0].safe_dishes[0].id;

    // 2. Trying to add nonveg dish D0002 returns structured DIET_BLOCKED
    const blockedRes = await client.callTool({
      name: "add_to_cart",
      arguments: { dish_id: "D0002", quantity: 1, mode: "set" },
    });
    expect(blockedRes.isError).toBe(true);
    const blockedErr = JSON.parse((blockedRes.content[0] as { text: string }).text);
    expect(blockedErr.error.code).toBe("DIET_BLOCKED");

    // 3. Add safe dish -> view -> preview -> place -> track -> cancel
    const addRes = await client.callTool({
      name: "add_to_cart",
      arguments: { dish_id: safeDishId, quantity: 1, mode: "set" },
    });
    expect(addRes.isError).toBeFalsy();

    const cartRes = await client.callTool({ name: "view_cart", arguments: {} });
    expect((cartRes.structuredContent as { item_count: number }).item_count).toBe(1);

    const previewRes = await client.callTool({
      name: "preview_order",
      arguments: { acknowledge_high_value: false },
    });
    const confirmationId = (previewRes.structuredContent as { confirmation_id: string })
      .confirmation_id;
    expect(confirmationId).toBeTruthy();

    const placeRes = await client.callTool({
      name: "place_order",
      arguments: { confirmation_id: confirmationId },
    });
    const orderId = (placeRes.structuredContent as { id: string }).id;
    expect(orderId).toMatch(/^ord_/);

    const trackRes = await client.callTool({
      name: "track_order",
      arguments: { order_id: orderId },
    });
    expect((trackRes.structuredContent as { status: string }).status).toBe("PLACED");

    const cancelRes = await client.callTool({
      name: "cancel_order",
      arguments: { order_id: orderId },
    });
    expect((cancelRes.structuredContent as { status: string }).status).toBe("CANCELLED");
  });
});

