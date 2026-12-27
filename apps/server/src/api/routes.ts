import { Router, type Response } from "express";
import { eq } from "drizzle-orm";
import {
  AddToCartInputSchema,
  EvalTokenSchema,
  GetMenuInputSchema,
  LoginSchema,
  PlaceOrderInputSchema,
  PreviewOrderInputSchema,
  SearchRestaurantsInputSchema,
  SignupSchema,
  TwiggyError,
  UpdateCartConstraintsInputSchema,
} from "@twiggy/shared";
import { getDb, getDbDriver, schema } from "../db/index.js";
import { env } from "../env.js";
import { requireAuth, type AuthenticatedRequest } from "./auth.middleware.js";
import {
  createEvalToken,
  loginUser,
  signupUser,
  toUserProfile,
  updateUserProfile,
} from "../services/auth.service.js";
import { getMenu, listCities, listCuisines, searchRestaurants } from "../services/catalog.service.js";
import { addToCart, clearCart, updateCartConstraints, viewCart } from "../services/cart.service.js";
import {
  cancelOrder,
  getUsualOrders,
  listOrders,
  placeOrders,
  previewOrder,
  trackOrder,
} from "../services/order.service.js";
import { advanceOrderStatus, emitOrderUpdate, orderEventBus } from "../simulator/order-simulator.js";
import { runGenieAgent, type ChatTurnMessage } from "../agent/agent.js";

function paramString(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? "";
  return value ?? "";
}

function handleError(res: Response, err: unknown): void {
  if (err instanceof TwiggyError) {
    res.status(err.statusCode).json(err.toJSON());
    return;
  }
  if (err && typeof err === "object" && "name" in err && err.name === "ZodError") {
    res.status(400).json({
      error: {
        code: "VALIDATION_ERROR",
        message: "Invalid request payload.",
        details: { issues: (err as { issues?: unknown }).issues },
      },
    });
    return;
  }
  console.error("[api] error:", err);
  res.status(500).json({
    error: {
      code: "INTERNAL_ERROR",
      message: err instanceof Error ? err.message : "Unexpected server error.",
    },
  });
}

export function createApiRouter(): Router {
  const router = Router();

  router.get("/health", (_req, res) => {
    res.json({
      ok: true,
      service: "twiggy-genie-server",
      db_driver: getDbDriver(),
      enforce_open_hours: env.ENFORCE_OPEN_HOURS,
      simulator_enabled: env.SIMULATOR_ENABLED,
      ai_provider:
        env.GEMINI_API_KEY
          ? "gemini"
          : env.GROQ_API_KEY
            ? "groq"
            : env.OPENAI_API_KEY
              ? "openai"
              : "local-planner",
      time: new Date().toISOString(),
    });
  });

  // Public metadata
  router.get("/api/meta", async (_req, res) => {
    try {
      const [cities, cuisines] = await Promise.all([listCities(), listCuisines()]);
      res.json({ cities, cuisines });
    } catch (err) {
      handleError(res, err);
    }
  });

  // Auth routes
  router.post("/api/auth/signup", async (req, res) => {
    try {
      const parsed = SignupSchema.parse(req.body);
      const result = await signupUser(parsed);
      res.status(201).json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post("/api/auth/login", async (req, res) => {
    try {
      const parsed = LoginSchema.parse(req.body);
      const result = await loginUser(parsed);
      res.json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post("/api/auth/eval-token", async (req, res) => {
    try {
      const parsed = EvalTokenSchema.parse(req.body ?? {});
      const result = await createEvalToken(parsed);
      res.status(201).json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get("/api/auth/me", requireAuth, (req: AuthenticatedRequest, res) => {
    res.json({ user: toUserProfile(req.user!) });
  });

  router.patch("/api/auth/me", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const body = req.body ?? {};
      const patch: {
        name?: string;
        diet?: string;
        allergens?: string[];
        budget?: number;
        city?: string;
      } = {};
      if (typeof body.name === "string") patch.name = body.name;
      if (typeof body.diet === "string") patch.diet = body.diet;
      if (Array.isArray(body.allergens)) {
        patch.allergens = body.allergens.filter((a: unknown): a is string => typeof a === "string");
      }
      if (body.budget !== undefined) {
        const b = Number(body.budget);
        if (!Number.isFinite(b) || b < 50 || b > 50000) {
          throw new TwiggyError("VALIDATION_ERROR", "Budget must be between ₹50 and ₹50,000.", 400);
        }
        patch.budget = Math.round(b);
      }
      if (typeof body.city === "string") patch.city = body.city;

      const user = await updateUserProfile(req.user!.id, patch);
      res.json({ user });
    } catch (err) {
      handleError(res, err);
    }
  });

  // Catalog routes
  router.get("/api/restaurants", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const parsed = SearchRestaurantsInputSchema.parse({
        query: req.query.query || undefined,
        cuisine: req.query.cuisine || undefined,
        city: req.query.city || undefined,
        food_types:
          typeof req.query.food_types === "string"
            ? req.query.food_types.split(",").map((type) => type.trim()).filter(Boolean)
            : undefined,
        veg_only: req.query.veg_only === "true" ? true : undefined,
        nonveg_only: req.query.nonveg_only === "true" ? true : undefined,
        veg_type: req.query.veg_type || undefined,
        jain_only: req.query.jain_only === "true" ? true : undefined,
        max_price: req.query.max_price ? Number(req.query.max_price) : undefined,
        min_rating: req.query.min_rating ? Number(req.query.min_rating) : undefined,
        max_eta: req.query.max_eta ? Number(req.query.max_eta) : undefined,
        max_spice: req.query.max_spice !== undefined && req.query.max_spice !== "" ? Number(req.query.max_spice) : undefined,
        min_spice: req.query.min_spice !== undefined && req.query.min_spice !== "" ? Number(req.query.min_spice) : undefined,
        limit: req.query.limit ? Number(req.query.limit) : 12,
      });
      const result = await searchRestaurants(req.user!, parsed);
      res.json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get("/api/restaurants/:id/menu", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const parsed = GetMenuInputSchema.parse({
        restaurant_id: req.params.id,
        query: req.query.query || undefined,
        max_price: req.query.max_price ? Number(req.query.max_price) : undefined,
        max_spice: req.query.max_spice !== undefined && req.query.max_spice !== "" ? Number(req.query.max_spice) : undefined,
      });
      const result = await getMenu(req.user!, parsed);
      res.json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  // Cart routes
  router.get("/api/cart", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const cart = await viewCart(req.user!);
      res.json(cart);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post("/api/cart/items", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const parsed = AddToCartInputSchema.parse(req.body);
      const cart = await addToCart(req.user!, parsed);
      res.json(cart);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.patch("/api/cart/constraints", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const parsed = UpdateCartConstraintsInputSchema.parse(req.body ?? {});
      const cart = await updateCartConstraints(req.user!, parsed);
      res.json(cart);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.delete("/api/cart", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const cart = await clearCart(req.user!);
      res.json(cart);
    } catch (err) {
      handleError(res, err);
    }
  });

  // Order routes
  router.post("/api/orders/preview", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const parsed = PreviewOrderInputSchema.parse(req.body ?? {});
      const preview = await previewOrder(req.user!, parsed);

      // Update agent consent table so UI-triggered previews stay in sync with Genie chat
      const db = getDb();
      await db
        .insert(schema.agentConsent)
        .values({
          userId: req.user!.id,
          pendingConfirmationId: preview.confirmation_id,
          pendingHighValue: preview.requires_high_value_ack,
          highValueWarned: preview.status === "HIGH_VALUE_ACK_REQUIRED",
          previewTurnId: "ui_preview",
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: schema.agentConsent.userId,
          set: {
            pendingConfirmationId: preview.confirmation_id,
            pendingHighValue: preview.requires_high_value_ack,
            highValueWarned: preview.status === "HIGH_VALUE_ACK_REQUIRED",
            previewTurnId: "ui_preview",
            updatedAt: new Date(),
          },
        });

      res.json(preview);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post("/api/orders", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const parsed = PlaceOrderInputSchema.parse(req.body);
      const placed = await placeOrders(req.user!, parsed);
      for (const order of placed) {
        emitOrderUpdate({
          order_id: order.id,
          user_id: req.user!.id,
          status: order.status,
          note: `Order placed at ${order.restaurant_name} (₹${order.total}).`,
        });
      }
      res.status(201).json(
        placed.length === 1 ? placed[0] : { ...placed[0], orders: placed },
      );
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get("/api/orders", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const orders = await listOrders(req.user!);
      res.json({ orders });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get("/api/orders/usual", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const items = await getUsualOrders(req.user!);
      res.json({ items });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get("/api/orders/:id", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const order = await trackOrder(req.user!, paramString(req.params.id));
      res.json(order);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post("/api/orders/:id/cancel", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const order = await cancelOrder(req.user!, paramString(req.params.id));
      emitOrderUpdate({
        order_id: order.id,
        user_id: req.user!.id,
        status: order.status,
        note: "Cancelled by user.",
      });
      res.json(order);
    } catch (err) {
      handleError(res, err);
    }
  });

  // Demo helper to advance a user's own order by one lifecycle step immediately
  router.post("/api/orders/:id/advance", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const orderId = paramString(req.params.id);
      await trackOrder(req.user!, orderId); // ownership check
      await advanceOrderStatus(orderId);
      const updated = await trackOrder(req.user!, orderId);
      res.json(updated);
    } catch (err) {
      handleError(res, err);
    }
  });

  // Bonus #2: Live order tracking over SSE
  router.get("/api/orders/:id/stream", requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const initial = await trackOrder(req.user!, paramString(req.params.id));
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("Connection", "keep-alive");
      res.flushHeaders?.();

      const send = (event: string, data: unknown) => {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };

      send("snapshot", initial);

      const channel = `order:${initial.id}`;
      const onUpdate = async (evt: { user_id?: string }) => {
        if (evt.user_id && evt.user_id !== req.user!.id) return;
        try {
          const fresh = await trackOrder(req.user!, initial.id);
          send("update", fresh);
        } catch {
          // ignore
        }
      };

      orderEventBus.on(channel, onUpdate);
      const heartbeat = setInterval(() => {
        res.write(": ping\n\n");
      }, 15000);

      req.on("close", () => {
        clearInterval(heartbeat);
        orderEventBus.off(channel, onUpdate);
        res.end();
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  // Genie Agent Chat endpoint (supports JSON and NDJSON streaming)
  router.post("/api/agent/chat", requireAuth, async (req: AuthenticatedRequest, res) => {
    const wantsStream = req.headers.accept?.includes("application/x-ndjson") || req.query.stream === "true";
    try {
      const rawMessages = Array.isArray(req.body?.messages) ? req.body.messages : [];
      const messages: ChatTurnMessage[] = rawMessages
        .filter((m: unknown): m is ChatTurnMessage => {
          return (
            typeof m === "object" &&
            m !== null &&
            "role" in m &&
            "content" in m &&
            ((m as ChatTurnMessage).role === "user" || (m as ChatTurnMessage).role === "assistant") &&
            typeof (m as ChatTurnMessage).content === "string"
          );
        })
        .slice(-20);

      if (messages.length === 0) {
        throw new TwiggyError("VALIDATION_ERROR", "Provide at least one user message.", 400);
      }

      if (wantsStream) {
        res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
        res.setHeader("Cache-Control", "no-cache, no-transform");
        res.setHeader("Connection", "keep-alive");
        res.flushHeaders?.();

        await runGenieAgent({
          user: req.user!,
          messages,
          onEvent: (evt) => {
            res.write(`${JSON.stringify(evt)}\n`);
          },
        });
        res.end();
        return;
      }

      const result = await runGenieAgent({ user: req.user!, messages });
      res.json(result);
    } catch (err) {
      if (wantsStream && res.headersSent) {
        res.write(
          `${JSON.stringify({
            type: "error",
            payload: { message: err instanceof Error ? err.message : "Agent error" },
          })}\n`,
        );
        res.end();
        return;
      }
      handleError(res, err);
    }
  });

  // Ensure consent row clean-up helper is available if user clears cart via UI
  router.get("/api/agent/consent", requireAuth, async (req: AuthenticatedRequest, res) => {
    const db = getDb();
    const [row] = await db
      .select()
      .from(schema.agentConsent)
      .where(eq(schema.agentConsent.userId, req.user!.id));
    res.json({ consent: row ?? null });
  });

  return router;
}

