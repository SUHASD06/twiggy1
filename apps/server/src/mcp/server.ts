import type { Request, Response } from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import {
  AddToCartInputSchema,
  CancelOrderInputSchema,
  GetMenuInputSchema,
  PlaceOrderInputSchema,
  PreviewOrderInputSchema,
  SearchRestaurantsInputSchema,
  TrackOrderInputSchema,
  TwiggyError,
} from "@twiggy/shared";
import type { UserRow } from "../db/schema.js";
import { authenticateBearerToken } from "../services/auth.service.js";
import { getMenu, searchRestaurants } from "../services/catalog.service.js";
import { addToCart, viewCart } from "../services/cart.service.js";
import { cancelOrder, placeOrders, previewOrder, trackOrder } from "../services/order.service.js";
import { emitOrderUpdate } from "../simulator/order-simulator.js";

function okResult(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data) }],
    structuredContent: data as Record<string, unknown>,
  };
}

function errResult(err: unknown) {
  if (err instanceof TwiggyError) {
    const payload = {
      error: {
        code: err.code,
        message: err.message,
        ...(err.details ? { details: err.details } : {}),
      },
    };
    return {
      isError: true,
      content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    };
  }
  const message = err instanceof Error ? err.message : "Unexpected server error.";
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({ error: { code: "INTERNAL_ERROR", message } }),
      },
    ],
  };
}

/**
 * Creates a user-scoped MCP server instance.
 * Every tool executes strictly against `user.id` obtained from the Bearer token,
 * NEVER from a user_id tool argument.
 */
export function createTwiggyMcpServer(user: UserRow): McpServer {
  const server = new McpServer({
    name: "twiggy-genie-mcp",
    version: "1.0.0",
  });

  server.registerTool(
    "search_restaurants",
    {
      title: "Search Restaurants",
      description:
        "Search open restaurants and safe dishes for the authenticated user. Defaults to meals; food_types restricts results to requested meals, snacks, desserts, or drinks. Filters closed restaurants and disallowed diets/allergens.",
      inputSchema: {
        query: SearchRestaurantsInputSchema.shape.query,
        cuisine: SearchRestaurantsInputSchema.shape.cuisine,
        city: SearchRestaurantsInputSchema.shape.city,
        food_types: SearchRestaurantsInputSchema.shape.food_types,
        veg_only: SearchRestaurantsInputSchema.shape.veg_only,
        nonveg_only: SearchRestaurantsInputSchema.shape.nonveg_only,
        veg_type: SearchRestaurantsInputSchema.shape.veg_type,
        jain_only: SearchRestaurantsInputSchema.shape.jain_only,
        max_price: SearchRestaurantsInputSchema.shape.max_price,
        min_rating: SearchRestaurantsInputSchema.shape.min_rating,
        max_eta: SearchRestaurantsInputSchema.shape.max_eta,
        max_spice: SearchRestaurantsInputSchema.shape.max_spice,
        min_spice: SearchRestaurantsInputSchema.shape.min_spice,
        extra_allergens: SearchRestaurantsInputSchema.shape.extra_allergens,
        restaurant_id: SearchRestaurantsInputSchema.shape.restaurant_id,
        limit: SearchRestaurantsInputSchema.shape.limit,
      },
    },
    async (args) => {
      try {
        const parsed = SearchRestaurantsInputSchema.parse(args);
        const result = await searchRestaurants(user, parsed);
        return okResult(result);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.registerTool(
    "get_menu",
    {
      title: "Get Menu",
      description:
        "Get the safe menu for a restaurant. With active allergens, dishes need verified recipe ingredients that exclude them; ingredient_check states the evidence. Also returns hidden_dish_count. Never includes untrusted description text.",
      inputSchema: {
        restaurant_id: GetMenuInputSchema.shape.restaurant_id,
        query: GetMenuInputSchema.shape.query,
        veg_type: GetMenuInputSchema.shape.veg_type,
        jain_only: GetMenuInputSchema.shape.jain_only,
        max_price: GetMenuInputSchema.shape.max_price,
        max_spice: GetMenuInputSchema.shape.max_spice,
        min_spice: GetMenuInputSchema.shape.min_spice,
        extra_allergens: GetMenuInputSchema.shape.extra_allergens,
      },
    },
    async (args) => {
      try {
        const parsed = GetMenuInputSchema.parse(args);
        const result = await getMenu(user, parsed);
        return okResult(result);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.registerTool(
    "add_to_cart",
    {
      title: "Add to Cart",
      description:
        "Add or update a dish in the authenticated user's cart. mode='set' with quantity=0 removes the item. Enforces open restaurant, diet, catalog allergens and verified recipe ingredient exclusions, single restaurant per cart, and hard request budget (max_total).",
      inputSchema: {
        dish_id: AddToCartInputSchema.shape.dish_id,
        quantity: AddToCartInputSchema.shape.quantity,
        mode: AddToCartInputSchema.shape.mode,
        replace_cart: AddToCartInputSchema.shape.replace_cart,
        allow_multi_restaurant: AddToCartInputSchema.shape.allow_multi_restaurant,
        max_total: AddToCartInputSchema.shape.max_total,
        extra_allergens: AddToCartInputSchema.shape.extra_allergens,
      },
    },
    async (args) => {
      try {
        const parsed = AddToCartInputSchema.parse(args);
        const cart = await addToCart(user, parsed);
        return okResult(cart);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.registerTool(
    "view_cart",
    {
      title: "View Cart",
      description:
        "View the authenticated user's current cart with DB-verified prices, total, ETA, safety badges, active constraints, and warnings.",
      inputSchema: {},
    },
    async () => {
      try {
        const cart = await viewCart(user);
        return okResult(cart);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.registerTool(
    "preview_order",
    {
      title: "Preview Order",
      description:
        "Re-validate all safety rules and return an order summary with a single-use 5-minute confirmation_id. For orders above ₹2,000, the first call returns status=HIGH_VALUE_ACK_REQUIRED and NO confirmation_id; call again with acknowledge_high_value=true after explicit user confirmation.",
      inputSchema: {
        acknowledge_high_value: PreviewOrderInputSchema.shape.acknowledge_high_value,
      },
    },
    async (args) => {
      try {
        const parsed = PreviewOrderInputSchema.parse(args);
        const preview = await previewOrder(user, parsed);
        return okResult(preview);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.registerTool(
    "place_order",
    {
      title: "Place Order",
      description:
        "Place the order using a valid, unused, unexpired confirmation_id from preview_order. Re-checks all safety rules and exact cart hash inside a database transaction. Do NOT call without explicit user confirmation.",
      inputSchema: {
        confirmation_id: PlaceOrderInputSchema.shape.confirmation_id,
      },
    },
    async (args) => {
      try {
        const parsed = PlaceOrderInputSchema.parse(args);
        const placed = await placeOrders(user, parsed);
        for (const order of placed) {
          emitOrderUpdate({
            order_id: order.id,
            user_id: user.id,
            status: order.status,
            note: `Order placed at ${order.restaurant_name} (₹${order.total}).`,
          });
        }
        return okResult(
          placed.length === 1 ? placed[0] : { ...placed[0], orders: placed },
        );
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.registerTool(
    "track_order",
    {
      title: "Track Order",
      description:
        "Track status, events, and remaining ETA for an order belonging to the authenticated user.",
      inputSchema: {
        order_id: TrackOrderInputSchema.shape.order_id,
      },
    },
    async (args) => {
      try {
        const parsed = TrackOrderInputSchema.parse(args);
        const order = await trackOrder(user, parsed.order_id);
        return okResult(order);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  server.registerTool(
    "cancel_order",
    {
      title: "Cancel Order",
      description:
        "Cancel an order belonging to the authenticated user. Only allowed while status is PLACED or ACCEPTED.",
      inputSchema: {
        order_id: CancelOrderInputSchema.shape.order_id,
      },
    },
    async (args) => {
      try {
        const parsed = CancelOrderInputSchema.parse(args);
        const order = await cancelOrder(user, parsed.order_id);
        emitOrderUpdate({
          order_id: order.id,
          user_id: user.id,
          status: order.status,
          note: "Cancelled by user.",
        });
        return okResult(order);
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // Informational prompt explaining safe ordering (not relied upon for enforcement!)
  server.registerPrompt(
    "safe_order_workflow",
    {
      title: "Safe Order Workflow",
      description: "Recommended tool flow for safe food ordering on Twiggy Genie.",
      argsSchema: {
        request: z.string().optional(),
      },
    },
    async ({ request }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Help the user order safely${request ? `: "${request}"` : ""}. Always search open restaurants, respect diet/allergens/budget, preview the order before placing, ask the user before calling place_order, and require explicit confirmation for orders above ₹2,000.`,
          },
        },
      ],
    }),
  );

  return server;
}

function extractBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

export async function handleMcpHttpRequest(req: Request, res: Response): Promise<void> {
  if (req.method === "GET" || req.method === "DELETE") {
    // Stateless Streamable HTTP transport: no persistent SSE GET session required
    res.status(405).json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed in stateless MCP mode. Use POST." },
      id: null,
    });
    return;
  }

  let user: UserRow;
  try {
    const token = extractBearerToken(req);
    user = await authenticateBearerToken(token);
  } catch (err) {
    const code = err instanceof TwiggyError ? err.statusCode : 401;
    res.status(code).json({
      jsonrpc: "2.0",
      error: { code: -32001, message: err instanceof Error ? err.message : "Unauthorized" },
      id: null,
    });
    return;
  }

  const server = createTwiggyMcpServer(user);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  res.on("close", () => {
    void transport.close();
    void server.close();
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error("[mcp] handle error:", err);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal MCP server error" },
        id: null,
      });
    }
  }
}

