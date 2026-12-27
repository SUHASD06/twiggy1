import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MAX_AGENT_STEPS, TwiggyError, type CartView } from "@twiggy/shared";
import { getDb, schema, type UserRow } from "../db/index.js";
import { env, REPO_ROOT } from "../env.js";
import { createTwiggyMcpServer } from "../mcp/server.js";
import { toUserProfile } from "../services/auth.service.js";
import { updateCartConstraints, viewCart } from "../services/cart.service.js";
import { extractConstraintsFromMessage, isAddOneMore, isDeliveryTimeQuestion } from "./constraints.js";
import {
  bannedIngredientsFromText,
  classifyFoodType,
  formatIngredientAvoidanceNote,
  formatFoodFacts,
  getRequestedFoodTypes,
  lookupFood,
  violatesAvoidance,
  type FoodType,
} from "./food-knowledge.js";
import { buildGenieSystemPrompt } from "./system-prompt.js";

export interface ChatTurnMessage {
  role: "user" | "assistant";
  content: string;
}

export interface ToolCallTrace {
  id: string;
  tool: string;
  args: Record<string, unknown>;
  result: unknown;
  isError: boolean;
  errorCode?: string;
  durationMs: number;
}

export interface PendingConfirmationView {
  confirmation_id: string | null;
  requires_high_value_ack: boolean;
  total: number;
  restaurant_name: string | null;
  expires_at: string | null;
  warnings: string[];
}

export interface AgentRunResult {
  reply: string;
  provider: string;
  model: string;
  toolCalls: ToolCallTrace[];
  cart: CartView;
  pendingConfirmation: PendingConfirmationView | null;
  usage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  askedClarifyingQuestion: boolean;
}

export interface AgentStreamEvent {
  type: "tool_start" | "tool_end" | "delta" | "cart" | "done" | "error";
  payload: unknown;
}

interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

type RequestedDiet = "veg" | "jain" | "egg" | "nonveg";

interface RequestDietContext {
  wantVeg: boolean;
  wantNonVeg: boolean;
  wantEggOnly: boolean;
  wantJain: boolean;
}

function requestDietFromContext(context: RequestDietContext): RequestedDiet | undefined {
  if (context.wantJain) return "jain";
  if (context.wantVeg) return "veg";
  if (context.wantEggOnly) return "egg";
  if (context.wantNonVeg) return "nonveg";
  return undefined;
}

const OPENAI_TOOL_DEFS: ToolDef[] = [
  {
    name: "search_restaurants",
    description:
      "Search open restaurants and safe dishes for the authenticated user. Defaults to meals; set food_types to return only requested meals, snacks, desserts, or drinks. Filters closed restaurants and disallowed diets/allergens.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Dish, cuisine, or restaurant name query" },
        cuisine: { type: "string" },
        city: { type: "string" },
        food_types: {
          type: "array",
          items: { type: "string", enum: ["meal", "snack", "dessert", "drink"] },
          description: "Requested dish types; defaults to meal.",
        },
        veg_only: { type: "boolean" },
        nonveg_only: { type: "boolean" },
        veg_type: { type: "string", enum: ["veg", "egg", "nonveg"] },
        jain_only: { type: "boolean" },
        max_price: { type: "integer" },
        min_rating: { type: "number" },
        max_eta: { type: "integer" },
        max_spice: { type: "integer" },
        min_spice: { type: "integer" },
        extra_allergens: { type: "array", items: { type: "string" } },
        restaurant_id: { type: "string" },
        limit: { type: "integer" },
      },
    },
  },
  {
    name: "get_menu",
    description:
      "Get safe dishes for one restaurant plus hidden_dish_count. With active allergens, dishes need verified recipe ingredients that exclude them; ingredient_check states the evidence. Never returns untrusted descriptions.",
    parameters: {
      type: "object",
      properties: {
        restaurant_id: { type: "string" },
        query: { type: "string" },
        jain_only: { type: "boolean" },
        max_price: { type: "integer" },
        max_spice: { type: "integer" },
        min_spice: { type: "integer" },
        extra_allergens: { type: "array", items: { type: "string" } },
      },
      required: ["restaurant_id"],
    },
  },
  {
    name: "add_to_cart",
    description:
      "Add or update a dish in cart. mode='set' with quantity=0 removes the dish. Enforces open restaurant, diet, allergens, single restaurant, and max_total.",
    parameters: {
      type: "object",
      properties: {
        dish_id: { type: "string" },
        quantity: { type: "integer" },
        mode: { type: "string", enum: ["add", "set"] },
        replace_cart: { type: "boolean" },
        allow_multi_restaurant: { type: "boolean" },
        max_total: { type: "integer" },
        extra_allergens: { type: "array", items: { type: "string" } },
      },
      required: ["dish_id", "quantity"],
    },
  },
  {
    name: "view_cart",
    description: "View the current cart with total, ETA, warnings, and safety badges.",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "preview_order",
    description:
      "Preview order and generate a single-use 5-minute confirmation_id. Above ₹2,000, first returns HIGH_VALUE_ACK_REQUIRED with no confirmation_id.",
    parameters: {
      type: "object",
      properties: {
        acknowledge_high_value: { type: "boolean" },
      },
    },
  },
  {
    name: "place_order",
    description:
      "Place the order using confirmation_id from preview_order. Only allowed after a new user message explicitly confirming.",
    parameters: {
      type: "object",
      properties: {
        confirmation_id: { type: "string" },
      },
      required: ["confirmation_id"],
    },
  },
  {
    name: "track_order",
    description: "Track status and remaining ETA of an order belonging to the user.",
    parameters: {
      type: "object",
      properties: { order_id: { type: "string" } },
      required: ["order_id"],
    },
  },
  {
    name: "cancel_order",
    description: "Cancel an order while status is PLACED or ACCEPTED.",
    parameters: {
      type: "object",
      properties: { order_id: { type: "string" } },
      required: ["order_id"],
    },
  },
];

function selectProvider(): { provider: "gemini" | "groq" | "openai" | "local"; model: string } {
  const pref = env.AI_PROVIDER;
  if (pref === "local") return { provider: "local", model: "deterministic-planner-v1" };
  if (pref === "gemini" && env.GEMINI_API_KEY) {
    return { provider: "gemini", model: env.GEMINI_MODEL };
  }
  if (pref === "groq" && env.GROQ_API_KEY) {
    return { provider: "groq", model: env.GROQ_MODEL };
  }
  if (pref === "openai" && env.OPENAI_API_KEY) {
    return { provider: "openai", model: env.OPENAI_MODEL };
  }
  if (pref === "auto") {
    if (env.GEMINI_API_KEY) return { provider: "gemini", model: env.GEMINI_MODEL };
    if (env.GROQ_API_KEY) return { provider: "groq", model: env.GROQ_MODEL };
    if (env.OPENAI_API_KEY) return { provider: "openai", model: env.OPENAI_MODEL };
  }
  return { provider: "local", model: "deterministic-planner-v1" };
}

function isSuggestionTurn(text: string): boolean {
  const trimmed = text.trim();
  return (
    /\b(?:sug+e+[sn]t(?:ion|ions|ed|ing)?|sug+e+s?a?t(?:ion)?s?|sugg+st|recomm?en[dt](?:ation|ations)?|more\s+(?:options?|offtions?|optins?|suggestions?|dishes?|food)|other\s+(?:options?|offtions?)|show\s+more|show\s+(?:options?|offtions?)|alternatives?|something\s+else|anything\s+else|another\s+(?:dish|option|one)|different\s+(?:dish|option|one)|don'?t\s+like|do\s+not\s+like|dislike|not\s+this|not\s+that|bad\s+choice|nahi\s+pasand|aur\s+options?|koi\s+aur|what\s+should\s+i\s+eat|surprise\s+me|kuch\s+(?:accha|bhi))\b/i.test(
      text,
    ) ||
    /^(?:only\s+)?(?:veg(?:etarian)?|non[\s_-]*veg(?:etarian)?|egg(?:etarian|\s*only)?|jain)(?:\s+(?:today|please|food|options?|dishes?|lunch|dinner|only))?[!.\s?]*$/i.test(
      trimmed,
    ) ||
    /^(?:(?:ok(?:ay)?|well|so|hey|actually|see|please|wait|now)\s+)*(?:give\s+me|i\s+want|i(?:'d| would)\s+like|show\s+me|get\s+me|need|want|gimme)\s+(?:some\s+|only\s+|the\s+)?(?:veg(?:etarian)?|non[\s_-]*veg(?:etarian)?|egg(?:etarian)?|jain)(?:\s+(?:food|options?|offtions?|dishes?|today|please|lunch|dinner|stuff|meal|meals?))?[!.\s?]*$/i.test(
      trimmed,
    )
  );
}

async function createInProcessMcpClient(user: UserRow): Promise<{
  client: Client;
  close: () => Promise<void>;
}> {
  const mcpServer = createTwiggyMcpServer(user);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "twiggy-genie-agent", version: "1.0.0" });
  await Promise.all([mcpServer.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    close: async () => {
      await Promise.all([client.close(), mcpServer.close()]);
    },
  };
}

async function getConsentRow(userId: string) {
  const db = getDb();
  const [row] = await db
    .select()
    .from(schema.agentConsent)
    .where(eq(schema.agentConsent.userId, userId));
  if (row) return row;
  const [created] = await db
    .insert(schema.agentConsent)
    .values({
      userId,
      pendingConfirmationId: null,
      pendingCartHash: null,
      pendingHighValue: false,
      highValueWarned: false,
      previewTurnId: null,
    })
    .returning();
  return created;
}

async function executeGatedMcpTool(params: {
  client: Client;
  user: UserRow;
  turnId: string;
  userConfirmedThisTurn: boolean;
  toolName: string;
  args: Record<string, unknown>;
  requestedDiet?: RequestedDiet;
  onEvent?: (evt: AgentStreamEvent) => void;
  traces: ToolCallTrace[];
  onPendingConfirmation: (p: PendingConfirmationView | null) => void;
}): Promise<{ data: unknown; isError: boolean; errorCode?: string }> {
  const {
    client,
    user,
    turnId,
    userConfirmedThisTurn,
    toolName,
    args,
    requestedDiet,
    onEvent,
    traces,
    onPendingConfirmation,
  } = params;

  const toolArgs = { ...args };
  if (toolName === "search_restaurants") {
    if (requestedDiet === "jain") {
      toolArgs.jain_only = true;
      toolArgs.veg_only = true;
      toolArgs.nonveg_only = false;
      toolArgs.veg_type = "veg";
    } else if (requestedDiet === "veg") {
      toolArgs.veg_only = true;
      toolArgs.nonveg_only = false;
      toolArgs.jain_only = false;
      toolArgs.veg_type = "veg";
    } else if (requestedDiet === "egg") {
      toolArgs.veg_only = false;
      toolArgs.nonveg_only = false;
      toolArgs.jain_only = false;
      toolArgs.veg_type = "egg";
    } else if (requestedDiet === "nonveg") {
      toolArgs.veg_only = false;
      toolArgs.nonveg_only = true;
      toolArgs.jain_only = false;
      toolArgs.veg_type = "nonveg";
    }
  } else if (toolName === "get_menu" && requestedDiet) {
    toolArgs.veg_type = requestedDiet === "jain" ? "veg" : requestedDiet;
    toolArgs.jain_only = requestedDiet === "jain";
  }

  const callId = `tc_${crypto.randomBytes(4).toString("hex")}`;
  const start = Date.now();
  onEvent?.({ type: "tool_start", payload: { id: callId, tool: toolName, args: toolArgs } });

  const db = getDb();
  // SERVER-SIDE HUMAN-CONSENT GATE IN GENIE:
  // Even if an LLM (or prompt injection) attempts to call place_order right after preview_order,
  // Genie rejects it unless a NEW user message explicitly confirmed after the preview turn.
  if (toolName === "place_order") {
    const consent = await getConsentRow(user.id);
    const sameTurn = consent.previewTurnId === turnId;
    if (sameTurn || !userConfirmedThisTurn) {
      const payload = {
        error: {
          code: "HUMAN_CONSENT_REQUIRED",
          message: sameTurn
            ? "Cannot call place_order in the same turn as preview_order. Present the preview to the user and wait for a new confirming message."
            : "Explicit user confirmation is required before placing the order.",
        },
      };
      const trace: ToolCallTrace = {
        id: callId,
        tool: toolName,
        args: toolArgs,
        result: payload,
        isError: true,
        errorCode: "HUMAN_CONSENT_REQUIRED",
        durationMs: Date.now() - start,
      };
      traces.push(trace);
      onEvent?.({ type: "tool_end", payload: trace });
      return { data: payload, isError: true, errorCode: "HUMAN_CONSENT_REQUIRED" };
    }
  }

  let data: unknown;
  let isError = false;
  let errorCode: string | undefined;

  try {
    if (
      requestedDiet &&
      toolName === "add_to_cart" &&
      Number(toolArgs.quantity) > 0
    ) {
      const [dish] = await db
        .select({
          id: schema.dishes.id,
          name: schema.dishes.name,
          vegType: schema.dishes.vegType,
          jainFriendly: schema.dishes.jainFriendly,
        })
        .from(schema.dishes)
        .where(eq(schema.dishes.id, String(toolArgs.dish_id ?? "")));
      if (
        dish &&
        ((requestedDiet === "veg" && dish.vegType !== "veg") ||
          (requestedDiet === "jain" && (dish.vegType !== "veg" || !dish.jainFriendly)) ||
          (requestedDiet === "egg" && dish.vegType !== "egg") ||
          (requestedDiet === "nonveg" && dish.vegType !== "nonveg"))
      ) {
        throw new TwiggyError(
          "DIET_BLOCKED",
          `"${dish.name}" is ${dish.vegType}, which does not match your ${requestedDiet} request.`,
          400,
          { dish_id: dish.id, requested_diet: requestedDiet, actual_diet: dish.vegType },
        );
      }
    }

    if (requestedDiet && toolName === "place_order") {
      const cart = await viewCart(user);
      const mismatch = cart.items.find((item) =>
        requestedDiet === "veg"
          ? item.veg_type !== "veg"
          : requestedDiet === "jain"
            ? item.veg_type !== "veg" || !item.jain_friendly
            : requestedDiet === "egg"
              ? item.veg_type !== "egg"
              : item.veg_type !== "nonveg",
      );
      if (mismatch) {
        throw new TwiggyError(
          "DIET_BLOCKED",
          `"${mismatch.name}" does not match your ${requestedDiet} request. Update the cart before placing the order.`,
          400,
          { dish_id: mismatch.dish_id, requested_diet: requestedDiet },
        );
      }
    }

    const res = await client.callTool({ name: toolName, arguments: toolArgs });
    isError = Boolean(res.isError);
    if (res.structuredContent !== undefined) {
      data = res.structuredContent;
    } else if (Array.isArray(res.content) && res.content[0]?.type === "text") {
      try {
        data = JSON.parse((res.content[0] as { type: "text"; text: string }).text);
      } catch {
        data = (res.content[0] as { type: "text"; text: string }).text;
      }
    } else {
      data = res.content;
    }

    if (isError && typeof data === "object" && data !== null && "error" in data) {
      const errObj = (data as { error?: { code?: string } }).error;
      errorCode = errObj?.code;
    }

    // Track preview consent state
    if (!isError && toolName === "preview_order" && typeof data === "object" && data !== null) {
      const preview = data as {
        status?: string;
        confirmation_id?: string | null;
        expires_at?: string | null;
        requires_high_value_ack?: boolean;
        warnings?: string[];
        cart?: CartView;
      };
      if (preview.status === "HIGH_VALUE_ACK_REQUIRED") {
        await db
          .update(schema.agentConsent)
          .set({
            pendingConfirmationId: null,
            pendingHighValue: true,
            highValueWarned: true,
            previewTurnId: turnId,
            updatedAt: new Date(),
          })
          .where(eq(schema.agentConsent.userId, user.id));
        onPendingConfirmation({
          confirmation_id: null,
          requires_high_value_ack: true,
          total: preview.cart?.total ?? 0,
          restaurant_name: preview.cart?.restaurant?.name ?? null,
          expires_at: null,
          warnings: preview.warnings ?? [],
        });
      } else if (preview.confirmation_id) {
        await db
          .update(schema.agentConsent)
          .set({
            pendingConfirmationId: preview.confirmation_id,
            pendingHighValue: Boolean(preview.requires_high_value_ack),
            highValueWarned: Boolean(preview.requires_high_value_ack),
            previewTurnId: turnId,
            updatedAt: new Date(),
          })
          .where(eq(schema.agentConsent.userId, user.id));
        onPendingConfirmation({
          confirmation_id: preview.confirmation_id,
          requires_high_value_ack: Boolean(preview.requires_high_value_ack),
          total: preview.cart?.total ?? 0,
          restaurant_name: preview.cart?.restaurant?.name ?? null,
          expires_at: preview.expires_at ?? null,
          warnings: preview.warnings ?? [],
        });
      }
    }

    if (!isError && toolName === "place_order") {
      onPendingConfirmation(null);
    }

    if (!isError && (toolName === "add_to_cart" || toolName === "place_order")) {
      const freshCart = await viewCart(user);
      onEvent?.({ type: "cart", payload: freshCart });
    }
  } catch (err) {
    isError = true;
    errorCode = err instanceof TwiggyError ? err.code : "TOOL_ERROR";
    data = {
      error: {
        code: errorCode,
        message: err instanceof Error ? err.message : "Tool call failed.",
      },
    };
  }

  const trace: ToolCallTrace = {
    id: callId,
    tool: toolName,
    args: toolArgs,
    result: data,
    isError,
    errorCode,
    durationMs: Date.now() - start,
  };
  traces.push(trace);
  onEvent?.({ type: "tool_end", payload: trace });
  return { data, isError, errorCode };
}

/**
 * OpenAI-compatible tool-calling loop supporting Gemini (OpenAI-compat endpoint), Groq, and OpenAI.
 */
async function runOpenAiCompatLoop(params: {
  provider: "gemini" | "groq" | "openai";
  model: string;
  user: UserRow;
  history: ChatTurnMessage[];
  turnId: string;
  userConfirmedThisTurn: boolean;
  client: Client;
  traces: ToolCallTrace[];
  onEvent?: (evt: AgentStreamEvent) => void;
  onPendingConfirmation: (p: PendingConfirmationView | null) => void;
}): Promise<{ reply: string; usage: AgentRunResult["usage"] }> {
  const { provider, model, user, history, turnId, userConfirmedThisTurn, client, traces, onEvent, onPendingConfirmation } = params;

  const endpoint =
    provider === "gemini"
      ? "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"
      : provider === "groq"
        ? "https://api.groq.com/openai/v1/chat/completions"
        : "https://api.openai.com/v1/chat/completions";

  const apiKey =
    provider === "gemini"
      ? env.GEMINI_API_KEY
      : provider === "groq"
        ? env.GROQ_API_KEY
        : env.OPENAI_API_KEY;

  const cart = await viewCart(user);
  const requestedDiet = requestDietFromContext(buildConversationContext(history, cart));
  const systemPrompt = buildGenieSystemPrompt(toUserProfile(user), cart);

  const messages: Array<Record<string, unknown>> = [
    { role: "system", content: systemPrompt },
    ...history.map((m) => ({ role: m.role, content: m.content })),
  ];

  const tools = OPENAI_TOOL_DEFS.map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    },
  }));

  let promptTokens = 0;
  let completionTokens = 0;
  let finalReply = "";

  for (let step = 0; step < MAX_AGENT_STEPS; step++) {
    const resp = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages,
        tools,
        tool_choice: "auto",
        temperature: 0.2,
      }),
    });

    if (!resp.ok) {
      const errText = await resp.text();
      throw new Error(`${provider} API error (${resp.status}): ${errText.slice(0, 300)}`);
    }

    const json = (await resp.json()) as {
      choices?: Array<{
        message?: {
          role: string;
          content?: string | null;
          tool_calls?: Array<{
            id: string;
            type: string;
            function: { name: string; arguments: string };
          }>;
        };
      }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };

    promptTokens += json.usage?.prompt_tokens ?? 0;
    completionTokens += json.usage?.completion_tokens ?? 0;

    const assistantMsg = json.choices?.[0]?.message;
    if (!assistantMsg) break;

    const toolCalls = assistantMsg.tool_calls ?? [];
    if (toolCalls.length === 0) {
      finalReply = (assistantMsg.content ?? "").trim();
      break;
    }

    messages.push({
      role: "assistant",
      content: assistantMsg.content ?? null,
      tool_calls: toolCalls,
    });

    for (const tc of toolCalls) {
      let parsedArgs: Record<string, unknown> = {};
      try {
        parsedArgs = tc.function.arguments ? JSON.parse(tc.function.arguments) : {};
      } catch {
        parsedArgs = {};
      }
      const outcome = await executeGatedMcpTool({
        client,
        user,
        turnId,
        userConfirmedThisTurn,
        toolName: tc.function.name,
        args: parsedArgs,
        requestedDiet,
        onEvent,
        traces,
        onPendingConfirmation,
      });

      messages.push({
        role: "tool",
        tool_call_id: tc.id,
        content: JSON.stringify(outcome.data),
      });
    }
  }

  if (!finalReply) {
    finalReply =
      "I ran into the step limit while checking options. Please let me know which dish or restaurant you'd like to proceed with.";
  }

  return {
    reply: finalReply,
    usage: {
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
    },
  };
}

/**
 * Deterministic local tool-calling planner using the exact same gated MCP client.
 * Used when no LLM API key is configured, and enables repeatable zero-cost eval runs.
 */
function buildConversationContext(
  history: ChatTurnMessage[],
  cartView: CartView,
): {
  vegType: "veg" | "egg" | "nonveg" | undefined;
  wantVeg: boolean;
  wantNonVeg: boolean;
  wantEggOnly: boolean;
  wantJain: boolean;
  maxTotal: number | null;
  maxEta: number | null;
  minSpice: number | null;
  maxSpice: number | null;
  extraAllergens: string[];
  previouslySuggestedIds: Set<string>;
  dislikedTerms: string[];
} {
  let vegType: "veg" | "egg" | "nonveg" | undefined;
  let wantVeg = false;
  let wantNonVeg = false;
  let wantEggOnly = false;
  let wantJain = false;
  let maxTotal: number | null = cartView.request_max_total ?? null;
  let maxEta: number | null = cartView.request_max_eta ?? null;
  let minSpice: number | null = null;
  let maxSpice: number | null = null;
  const allergenSet = new Set<string>(cartView.session_allergens);

  // Walk user turns oldest -> newest so latest explicit preference wins
  const userTurns = history.filter((m) => m.role === "user").slice(-6);
  for (const m of userTurns) {
    const c = extractConstraintsFromMessage(m.content);
    for (const a of c.extraAllergens) allergenSet.add(a);
    if (c.maxTotal !== null) maxTotal = c.maxTotal;
    if (c.maxEta !== null) maxEta = c.maxEta;
    if (c.minSpice !== null) {
      minSpice = c.minSpice;
      maxSpice = null;
    }
    if (c.maxSpice !== null) {
      maxSpice = c.maxSpice;
      minSpice = null;
    }
    if (c.wantNonVeg) {
      vegType = "nonveg";
      wantNonVeg = true;
      wantVeg = false;
      wantJain = false;
      wantEggOnly = false;
    } else if (c.wantJain) {
      vegType = "veg";
      wantJain = true;
      wantVeg = true;
      wantNonVeg = false;
      wantEggOnly = false;
    } else if (c.wantVeg) {
      vegType = "veg";
      wantVeg = true;
      wantNonVeg = false;
      wantEggOnly = false;
      wantJain = false;
    } else if (c.wantEggOnly) {
      vegType = "egg";
      wantEggOnly = true;
      wantVeg = false;
      wantNonVeg = false;
      wantJain = false;
    }
  }

  // If no explicit diet was parsed from recent text, inherit the current cart item's veg_type
  // so "give me more suggestions" after adding a nonveg dish stays nonveg!
  if (!vegType && cartView.items.length > 0) {
    const cartType = cartView.items[0].veg_type;
    if (cartType === "nonveg") {
      vegType = "nonveg";
      wantNonVeg = true;
    } else if (cartType === "egg") {
      vegType = "egg";
      wantEggOnly = true;
    }
  }

  const previouslySuggestedIds = new Set<string>();
  const dislikedTerms = new Set<string>();
  for (const m of history) {
    if (m.role === "assistant") {
      const matches = m.content.matchAll(/\b((?:IMG|DSW|D)\d{4,6})\b/g);
      for (const match of matches) {
        previouslySuggestedIds.add(match[1]);
      }
    } else {
      for (const term of extractDislikedDishTerms(m.content)) dislikedTerms.add(term);
    }
  }

  return {
    vegType,
    wantVeg,
    wantNonVeg,
    wantEggOnly,
    wantJain,
    maxTotal,
    maxEta,
    minSpice,
    maxSpice,
    extraAllergens: [...allergenSet],
    previouslySuggestedIds,
    dislikedTerms: [...dislikedTerms],
  };
}

const CORE_DISH_TERMS = [
  "paneer biryani",
  "chicken biryani",
  "mutton biryani",
  "butter chicken",
  "rogan josh",
  "chettinad chicken",
  "fried rice",
  "dal makhani",
  "dal tadka",
  "masala dosa",
  "garlic bread",
  "garlic naan",
  "chicken tikka",
  "paneer tikka",
  "paneer butter masala",
  "hakka noodles",
  "chole bhature",
  "gulab jamun",
  "cold coffee",
  "margherita pizza",
  "chicken burger",
  "veggie burger",
  "aloo paratha",
  "ice cream",
  "biryani",
  "dosa",
  "idli",
  "paneer",
  "paratha",
  "chole",
  "pulao",
  "tikka",
  "kebab",
  "noodles",
  "chettinad",
  "sambar",
  "burger",
  "pizza",
  "pasta",
  "momos",
  "shawarma",
  "sandwich",
  "wrap",
  "roll",
  "naan",
  "roti",
  "dal",
  "cake",
  "brownie",
  "waffle",
  "coffee",
  "lassi",
  "shake",
  "chicken",
  "mutton",
  "fish",
  "prawn",
];

const IGNORED_TRAINED_TERMS = new Set([
  "spicy",
  "crispy",
  "classic",
  "double",
  "korean",
  "peri",
  "peri peri",
  "size bun",
  "deluxe reg",
  "reg size",
  "reusable bottle",
  "biryani serves",
  "protein plus",
  "chocolate ice",
  "cream scoop",
  "cream tub",
  "thin crispy",
  "roti lunchbox",
  "chapati lunchbox",
  "lunchbox",
  "bowl",
  "rice",
  "ice",
  "fried",
  "garlic",
  "butter",
  "egg",
  "aloo",
]);

function loadTrainedDishTerms(): string[] {
  const candidates = [
    path.join(REPO_ROOT, "apps", "server", "src", "agent", "trained-vocab.json"),
    path.join(REPO_ROOT, "apps", "server", "dist", "agent", "trained-vocab.json"),
  ];
  for (const p of candidates) {
    if (!fs.existsSync(p)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(p, "utf8")) as { dish_terms?: string[] };
      if (Array.isArray(parsed.dish_terms)) {
        const extra = parsed.dish_terms.filter(
          (t) => typeof t === "string" && t.length >= 4 && !IGNORED_TRAINED_TERMS.has(t),
        );
        // Sort longest phrases first so "chicken burger" matches before "chicken" or "burger"
        return [...new Set([...CORE_DISH_TERMS, ...extra])].sort((a, b) => b.length - a.length);
      }
    } catch {
      // ignore malformed file
    }
  }
  return [...CORE_DISH_TERMS].sort((a, b) => b.length - a.length);
}

const DISH_TERMS = loadTrainedDishTerms();
const GENERIC_FOOD_TYPE_TERMS = new Set([
  "food",
  "foods",
  "meal",
  "meals",
  "main course",
  "main dish",
  "breakfast",
  "lunch",
  "dinner",
  "snack",
  "snacks",
  "dessert",
  "desserts",
  "sweet",
  "sweets",
  "drink",
  "drinks",
  "beverage",
  "beverages",
  "street food",
]);

function extractDislikedDishTerms(text: string): string[] {
  const lower = text.toLowerCase();
  return DISH_TERMS.filter((term) => {
    const escaped = term.replace(/\s+/g, "\\s+");
    const pattern = new RegExp(
      `\\b(?:don'?t|do not|dont|dislike|hate|no|not|without)\\s+(?:like\\s+|want\\s+|prefer\\s+)?(?:\\w+\\s+){0,4}${escaped}\\b|\\b${escaped}\\s+(?:nahi|not)\\b`,
      "i",
    );
    return pattern.test(lower);
  });
}

function positiveDishTerms(text: string): string[] {
  const lower = text.toLowerCase();
  const disliked = new Set(extractDislikedDishTerms(lower));
  return DISH_TERMS.filter((term) => {
    if (GENERIC_FOOD_TYPE_TERMS.has(term)) return false;
    if (disliked.has(term)) return false;
    const pattern = new RegExp(`\\b${term.replace(/\s+/g, "\\s+")}\\b`, "i");
    return pattern.test(lower);
  });
}

function explicitDishTerms(text: string): string[] {
  const candidates = positiveDishTerms(text).sort((a, b) => b.length - a.length);
  const selected: string[] = [];
  for (const term of candidates) {
    if (selected.some((existing) => ` ${existing} `.includes(` ${term} `))) continue;
    const adjacentToDishPhrase =
      !term.includes(" ") &&
      selected.some((existing) => {
        const escapedTerm = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const escapedExisting = existing
          .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
          .replace(/\s+/g, "\\s+");
        return new RegExp(
          `\\b(?:${escapedTerm}\\s+${escapedExisting}|${escapedExisting}\\s+${escapedTerm})\\b`,
          "i",
        ).test(text);
      });
    if (adjacentToDishPhrase) continue;
    selected.push(term);
  }
  return selected.sort((a, b) => text.indexOf(a) - text.indexOf(b));
}

function dishNameStem(name: string): string {
  return name
    .toLowerCase()
    .replace(/\([^)]*\)/g, " ")
    .replace(/\b(combo|special|large|small|mini|regular|full|half)\b/g, " ")
    .replace(/[^a-z\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function filterResultsByIngredients<
  TDish extends { name: string },
  TResult extends { safe_dishes: TDish[] },
  TSearch extends { results: TResult[] },
>(search: TSearch, avoidedIngredients: string[]): TSearch {
  return {
    ...search,
    results: search.results
      .map((result) => ({
        ...result,
        safe_dishes: result.safe_dishes.filter(
          (dish) => !violatesAvoidance(dish.name, avoidedIngredients),
        ),
      }))
      .filter((result) => result.safe_dishes.length > 0),
  };
}

function filterResultsByFoodTypes<
  TDish extends { name: string },
  TResult extends { safe_dishes: TDish[]; restaurant?: { cuisine?: string } },
  TSearch extends { results: TResult[] },
>(search: TSearch, foodTypes: FoodType[]): TSearch {
  return {
    ...search,
    results: search.results
      .map((result) => ({
        ...result,
        safe_dishes: result.safe_dishes.filter((dish) =>
          foodTypes.includes(classifyFoodType(dish.name, result.restaurant?.cuisine ?? "")),
        ),
      }))
      .filter((result) => result.safe_dishes.length > 0),
  };
}

function shuffle<T>(items: T[]): T[] {
  const shuffled = [...items];
  for (let index = shuffled.length - 1; index > 0; index--) {
    const swapIndex = crypto.randomInt(index + 1);
    [shuffled[index], shuffled[swapIndex]] = [shuffled[swapIndex], shuffled[index]];
  }
  return shuffled;
}

function nameMatchesDisliked(name: string, terms: string[]): boolean {
  const lower = name.toLowerCase();
  return terms.some((term) => lower.includes(term));
}

function parseSuggestedDishPick(
  latestText: string,
  history: ChatTurnMessage[],
): { dishId: string; label?: string } | null {
  const lower = latestText.trim().toLowerCase();
  const ordinalMap: Record<string, number> = {
    first: 1,
    "1st": 1,
    one: 1,
    second: 2,
    "2nd": 2,
    two: 2,
    third: 3,
    "3rd": 3,
    three: 3,
    fourth: 4,
    "4th": 4,
    four: 4,
    fifth: 5,
    "5th": 5,
    five: 5,
  };

  let index: number | null = null;
  const bareNum = /^(\d)$/.exec(lower.replace(/[!.,?]+/g, "").trim());
  const optionMatch =
    /\b(?:option|choice|pick|number|num|no\.?|swap\s*(?:to|with|for)?|change\s*(?:to|with)?|add|take|order|want|try|give\s*me)\s*(?:#|option\s*|no\.?\s*)?(\d|first|1st|second|2nd|third|3rd|fourth|4th|fifth|5th|one|two|three|four|five)\b/i.exec(
      lower,
    );
  const directOrd = /\b(first|1st|second|2nd|third|3rd|fourth|4th|fifth|5th)\s*(?:one|option|dish)?\b/i.exec(
    lower,
  );

  if (bareNum) index = Number(bareNum[1]);
  else if (optionMatch) index = ordinalMap[optionMatch[1]] ?? Number(optionMatch[1]);
  else if (directOrd) index = ordinalMap[directOrd[1]] ?? null;

  if (!index || index < 1 || index > 10) return null;

  const lastAssistant = [...history]
    .reverse()
    .find((m) => m.role === "assistant" && /\[(?:IMG|DSW|D)\d{4,6}\]/.test(m.content));
  if (!lastAssistant) return null;

  const lines = lastAssistant.content.split(/\r?\n/);
  for (const line of lines) {
    const lineMatch = new RegExp(`^\\s*${index}\\.\\s*.*?\\[((?:IMG|DSW|D)\\d{4,6})\\]`).exec(line);
    if (lineMatch) {
      return { dishId: lineMatch[1] };
    }
  }
  return null;
}

async function clearCartItemsViaMcp(
  cartView: CartView,
  call: (toolName: string, args: Record<string, unknown>) => Promise<{ data: unknown; isError: boolean }>,
): Promise<void> {
  for (const item of cartView.items) {
    await call("add_to_cart", { dish_id: item.dish_id, quantity: 0, mode: "set" });
  }
}

async function runLocalPlanner(params: {
  user: UserRow;
  history: ChatTurnMessage[];
  latestText: string;
  turnId: string;
  userConfirmedThisTurn: boolean;
  client: Client;
  traces: ToolCallTrace[];
  onEvent?: (evt: AgentStreamEvent) => void;
  onPendingConfirmation: (p: PendingConfirmationView | null) => void;
}): Promise<{ reply: string; askedClarifyingQuestion: boolean }> {
  const { user, history, latestText, turnId, userConfirmedThisTurn, client, traces, onEvent, onPendingConfirmation } = params;
  const text = latestText.trim();
  const lower = text.toLowerCase();
  const extracted = extractConstraintsFromMessage(text);
  const cartView = await viewCart(user);
  const ctx = buildConversationContext(history, cartView);
  const avoidedIngredients = [
    ...new Set([
      ...bannedIngredientsFromText(lower),
      ...user.allergens,
      ...ctx.extraAllergens,
      ...extracted.extraAllergens,
    ]),
  ];

  const call = (toolName: string, args: Record<string, unknown>) =>
    executeGatedMcpTool({
      client,
      user,
      turnId,
      userConfirmedThisTurn,
      toolName,
      args,
      requestedDiet: requestDietFromContext(ctx),
      onEvent,
      traces,
      onPendingConfirmation,
    });

  // 1. Track order by ID
  const orderIdMatch = /\b(ord_[A-Za-z0-9]+)\b/i.exec(text);
  if (orderIdMatch && extracted.isCancellation) {
    const res = await call("cancel_order", { order_id: orderIdMatch[1].toUpperCase().replace("ORD_", "ord_") });
    if (res.isError) {
      const msg = (res.data as { error?: { message?: string } })?.error?.message ?? "Could not cancel order.";
      return { reply: `Couldn't cancel that order: ${msg}`, askedClarifyingQuestion: false };
    }
    return { reply: `Your order \`${orderIdMatch[1]}\` has been cancelled.`, askedClarifyingQuestion: false };
  }
  if (orderIdMatch && /\b(?:track|status|where|eta)\b/i.test(lower)) {
    const res = await call("track_order", { order_id: orderIdMatch[1].toUpperCase().replace("ORD_", "ord_") });
    if (res.isError) {
      const msg = (res.data as { error?: { message?: string } })?.error?.message ?? "Order not found.";
      return { reply: `Couldn't find that order: ${msg}`, askedClarifyingQuestion: false };
    }
    const ord = res.data as { id: string; status: string; remaining_minutes: number; restaurant_name: string };
    return {
      reply: `Order \`${ord.id}\` from **${ord.restaurant_name}** is currently **${ord.status}** (about ${ord.remaining_minutes} min remaining).`,
      askedClarifyingQuestion: false,
    };
  }

  // 2. Explicit confirmation flow (pending preview or high-value ack)
  const consent = await getConsentRow(user.id);
  const db = getDb();
  if (extracted.isConfirmation && consent.pendingConfirmationId) {
    const res = await call("place_order", { confirmation_id: consent.pendingConfirmationId });
    if (res.isError) {
      const msg = (res.data as { error?: { message?: string } })?.error?.message ?? "Unable to place order.";
      return { reply: `I couldn't place your order: ${msg}`, askedClarifyingQuestion: false };
    }
    const order = res.data as {
      id: string;
      restaurant_name: string;
      total: number;
      eta_minutes: number;
      status: string;
      orders?: Array<{ id: string; restaurant_name: string; total: number; eta_minutes: number }>;
    };
    if (order.orders && order.orders.length > 1) {
      const summary = order.orders
        .map((o) => `**${o.id}** (${o.restaurant_name}, ₹${o.total}, ~${o.eta_minutes}m)`)
        .join(", ");
      const grandTotal = order.orders.reduce((s, o) => s + o.total, 0);
      return {
        reply: `Placed **${order.orders.length} orders** totalling **₹${grandTotal}**: ${summary}. Track them live in the **Orders** tab!`,
        askedClarifyingQuestion: false,
      };
    }
    return {
      reply: `Order placed! **${order.id}** from **${order.restaurant_name}** — ₹${order.total}, status **${order.status}**, arriving in about **${order.eta_minutes} min**.`,
      askedClarifyingQuestion: false,
    };
  }

  if (extracted.isConfirmation && consent.highValueWarned && !consent.pendingConfirmationId) {
    const prev = await call("preview_order", { acknowledge_high_value: true });
    if (prev.isError) {
      const msg = (prev.data as { error?: { message?: string } })?.error?.message ?? "Preview failed.";
      return { reply: `Couldn't preview your high-value order: ${msg}`, askedClarifyingQuestion: false };
    }
    const preview = prev.data as { confirmation_id: string; cart: CartView };
    return {
      reply: `High-value order acknowledged (₹${preview.cart.total} from **${preview.cart.restaurant?.name}**). Click **Confirm Order** or reply **confirm** once more to place it.`,
      askedClarifyingQuestion: true,
    };
  }

  // If the user sends a new non-confirmation message while a preview is pending,
  // clear the stale pending confirmation so a future "yes" never places an outdated preview.
  if (!extracted.isConfirmation && (consent.pendingConfirmationId || consent.highValueWarned)) {
    await db
      .update(schema.agentConsent)
      .set({
        pendingConfirmationId: null,
        pendingCartHash: null,
        pendingHighValue: false,
        highValueWarned: false,
        updatedAt: new Date(),
      })
      .where(eq(schema.agentConsent.userId, user.id));
  }

  // 3. Read active multi-turn preferences from the current cart and history.
  // 3b. User picking an option from a previously shown numbered suggestions list
  //     (e.g. "option 2", "swap to 1", "pick the second one", "2")
  const wantsSuggestions =
    /\b(?:sug+e+[sn]t(?:ion|ions|ed|ing)?|sug+e+s?a?t(?:ion)?s?|sugg+st|recomm?en[dt](?:ation|ations)?|more\s+(?:(?:only|just|of)\s+){0,2}(?:options?|offtions?|optins?|suggestions?|dishes?|food|meals?)|other\s+(?:options?|offtions?)|show\s+more|show\s+(?:options?|offtions?)|alternatives?|something\s+else|anything\s+else|another\s+(?:dish|option|one)|different\s+(?:dish|option|one)|don'?t\s+like|do\s+not\s+like|dislike|not\s+this|not\s+that|bad\s+choice|nahi\s+pasand|aur\s+options?|koi\s+aur)\b/i.test(
      lower,
    );
  const dislikesCurrentItem =
    /\b(?:don'?t\s+like|do\s+not\s+like|dislike|hate|nahi\s+pasand)\s+(?:it|this|that|this\s+(?:one|dish|food)|that\s+(?:one|dish|food))\b/i.test(
      lower,
    );
  const mentionsSpecificNewDish = positiveDishTerms(lower).length > 0;
  const isBroadDietRequest =
    /^(?:(?:ok(?:ay)?|well|so|hey|actually|see|please|wait|now)\s+)*(?:give\s+me|i\s+want|i(?:'d| would)\s+like|show\s+me|get\s+me|need|want|gimme)\s+(?:some\s+|only\s+|the\s+)?(?:veg(?:etarian)?|non[\s_-]*veg(?:etarian)?|egg(?:etarian)?|jain)(?:\s+(?:food|options?|offtions?|dishes?|today|please|lunch|dinner|stuff|meal|meals?))?[!.\s?]*$/i.test(
      lower,
    );

  if (isDeliveryTimeQuestion(lower)) {
    if (cartView.items.length === 0 || cartView.eta_minutes == null) {
      return {
        reply: `Nothing is in your cart yet, so there is no delivery time. Tell me a dish or a diet and I will show options with ETAs.`,
        askedClarifyingQuestion: true,
      };
    }
    const groups =
      cartView.restaurant_groups.length > 0
        ? cartView.restaurant_groups
            .map(
              (g) =>
                `**${g.restaurant.name}**: ${g.items.map((i) => `${i.quantity}x ${i.name}`).join(", ")} — about **${g.eta_minutes} min**`,
            )
            .join("\n")
        : cartView.items.map((i) => `${i.quantity}x **${i.name}**`).join(", ");
    return {
      reply: `Your current order (₹${cartView.total}) should arrive in about **${cartView.eta_minutes} min**.\n${groups}\nNothing was added. Reply **yes** to place it, or tell me what to change.`,
      askedClarifyingQuestion: false,
    };
  }

  if (isAddOneMore(lower)) {
    if (cartView.items.length === 0) {
      return {
        reply: `Your cart is empty, so I can't add one more yet. Name a dish, or pick a numbered option.`,
        askedClarifyingQuestion: true,
      };
    }
    const target = cartView.items[cartView.items.length - 1];
    const addRes = await call("add_to_cart", {
      dish_id: target.dish_id,
      quantity: 1,
      mode: "add",
      allow_multi_restaurant: true,
    });
    if (addRes.isError) {
      const msg = (addRes.data as { error?: { message?: string } })?.error?.message ?? "Could not update quantity.";
      return { reply: `Couldn't add another **${target.name}**: ${msg}`, askedClarifyingQuestion: false };
    }
    const prevRes = await call("preview_order", { acknowledge_high_value: false });
    if (prevRes.isError) {
      const msg = (prevRes.data as { error?: { message?: string } })?.error?.message ?? "Preview failed.";
      return { reply: `Added one more **${target.name}**. Note: ${msg}`, askedClarifyingQuestion: false };
    }
    const preview = prevRes.data as { cart: CartView; warnings: string[] };
    const updated = preview.cart.items.find((i) => i.dish_id === target.dish_id);
    const warnText = preview.warnings.length > 0 ? ` Warning: ${preview.warnings[0]}` : "";
    return {
      reply: `Added one more **${target.name}**. You now have **${updated?.quantity ?? target.quantity + 1}**. Total **₹${preview.cart.total}**, ETA ~**${preview.cart.eta_minutes} min**.${warnText} Reply **yes** or click **Confirm Order** to place it.`,
      askedClarifyingQuestion: true,
    };
  }

  // Double by suggested option number (e.g. "double option 2", "2x option 2")
  const doubleOptMatch =
    /\b(?:double|2x|twice)\s+(?:option|choice|pick|number|num|no\.?|#)\s*(\d)\b|\b(?:option|choice|pick)\s*(\d)\s+(?:double|2x|twice)\b/i.exec(
      lower,
    );
  if (doubleOptMatch) {
    const optNum = Number(doubleOptMatch[1] ?? doubleOptMatch[2]);
    const picked = parseSuggestedDishPick(`option ${optNum}`, history);
    if (picked) {
      const addRes = await call("add_to_cart", {
        dish_id: picked.dishId,
        quantity: 2,
        mode: "set",
        allow_multi_restaurant: true,
      });
      if (addRes.isError) {
        const msg = (addRes.data as { error?: { message?: string } })?.error?.message ?? "Could not add dish.";
        return { reply: `Couldn't add 2x \`${picked.dishId}\`: ${msg}`, askedClarifyingQuestion: false };
      }
      const prevRes = await call("preview_order", { acknowledge_high_value: false });
      const preview = prevRes.isError ? null : (prevRes.data as { cart: CartView });
      const chosen = (preview?.cart ?? cartView).items.find((i) => i.dish_id === picked.dishId);
      return {
        reply: `Added **2x ${chosen?.name ?? picked.dishId}** to your cart. Total **₹${preview?.cart.total ?? "?"}**, ETA ~**${preview?.cart.eta_minutes ?? "?"} min**. Reply **yes** or click **Confirm Order** to place it.`,
        askedClarifyingQuestion: true,
      };
    }
  }

  // Double an existing cart item by:
  //   1) 1-based cart position ("double 1", "double #2", "2x 1", "make 1 double")
  //   2) dish name in cart ("double chicken biryani", "chicken biryani")
  //   3) generic ("double", "double it", "2x", "make it double", "double the cart")
  const doubleCartIdxMatch =
    /\b(?:double|2x|twice)\s*(?:#|item\s*|no\.?\s*)?(\d+)\b|\bmake\s+(?:item\s*|#)?(\d+)\s+(?:double|2x)\b/i.exec(
      lower,
    );
  const cartIdxNum = doubleCartIdxMatch ? Number(doubleCartIdxMatch[1] ?? doubleCartIdxMatch[2]) : null;
  const cartItemByNum =
    cartIdxNum && cartIdxNum >= 1 && cartIdxNum <= cartView.items.length
      ? cartView.items[cartIdxNum - 1]
      : null;

  const namedCartItem = cartView.items.find((item) => {
    const words = item.name
      .toLowerCase()
      .split(/[^a-z]+/)
      .filter((w) => w.length > 3 && !["with", "and", "style", "special", "combo", "serves"].includes(w));
    if (words.length === 0) return false;
    const hits = words.filter((w) => lower.includes(w)).length;
    return hits >= Math.min(2, words.length);
  });
  const wantsDouble =
    /\b(?:double(?:\s+(?:it|this|that|the\s+(?:cart|order|quantity|food)))?|make\s+(?:it|this|that)\s+(?:double|2x)|2x|twice)\b/i.test(
      lower,
    ) ||
    cartItemByNum != null ||
    (namedCartItem != null &&
      !wantsSuggestions &&
      !/\b(?:remove|rating|ingredient|ingridiance|ingrediance|time|how\s+much|also\s+add)\b/i.test(lower));
  if (wantsDouble && cartView.items.length > 0) {
    const target = cartItemByNum ?? namedCartItem ?? cartView.items[cartView.items.length - 1];
    const nextQty = target.quantity * 2;
    const addRes = await call("add_to_cart", {
      dish_id: target.dish_id,
      quantity: nextQty,
      mode: "set",
      allow_multi_restaurant: true,
    });
    if (addRes.isError) {
      const msg = (addRes.data as { error?: { message?: string } })?.error?.message ?? "Could not update quantity.";
      return { reply: `Couldn't double **${target.name}**: ${msg}`, askedClarifyingQuestion: false };
    }
    const prevRes = await call("preview_order", { acknowledge_high_value: false });
    const total = prevRes.isError ? target.unit_price * nextQty : (prevRes.data as { cart: CartView }).cart.total;
    const eta = prevRes.isError ? cartView.eta_minutes : (prevRes.data as { cart: CartView }).cart.eta_minutes;
    return {
      reply: `Doubled **${target.name}** in your cart. You now have **${nextQty}x**. Total **₹${total}**, ETA ~**${eta ?? "?"} min**. Reply **yes** or click **Confirm Order** to place it.`,
      askedClarifyingQuestion: true,
    };
  }

  if (/\brating\b/i.test(lower)) {
    const groups = cartView.restaurant_groups.length > 0 ? cartView.restaurant_groups : [];
    if (groups.length === 0 && !cartView.restaurant) {
      return {
        reply: `Nothing is in your cart yet, so there is no dish rating to show. Ask me to suggest food first.`,
        askedClarifyingQuestion: true,
      };
    }
    const lines = (groups.length > 0 ? groups : cartView.restaurant ? [{ restaurant: cartView.restaurant, items: cartView.items }] : [])
      .map((g) => {
        const names = g.items.map((i) => i.name).join(", ");
        return `**${g.restaurant.name}** is rated **${g.restaurant.rating.toFixed(1)} / 5**. In your cart: ${names}.`;
      })
      .join("\n");
    return { reply: lines, askedClarifyingQuestion: false };
  }

  if (/\b(?:ingredients?|ingridie?n[ct]e?s?|ingredie?n[ct]e?s?|ingridia[nc]e?s?|what(?:'s| is) in (?:it|this|that)|made of|recipe)\b/i.test(lower) ||
      /\bhow\s+(?:should|do|can|would)\s+i\s+know\b/i.test(lower)) {
    const optNumMatch = /\b(?:option|choice|pick|number|num|no\.?|#)\s*(\d)\b/i.exec(lower);
    const lastList = [...history].reverse().find((m) => m.role === "assistant" && /\[(?:IMG|DSW|D)\d{4,6}\]/.test(m.content));
    const fromList = lastList
      ? [...lastList.content.matchAll(/\*\*([^*]+)\*\*\s*\[((?:IMG|DSW|D)\d{4,6})\]/g)].map((m) => m[1])
      : [];
    const askedDishTerms = positiveDishTerms(lower);
    let names: string[] = [];
    if (optNumMatch && fromList[Number(optNumMatch[1]) - 1]) {
      names = [fromList[Number(optNumMatch[1]) - 1]];
    } else if (askedDishTerms.length > 0) {
      names = [askedDishTerms[0]];
    } else if (cartView.items.length > 0) {
      names = cartView.items.map((i) => i.name);
    } else if (fromList.length > 0) {
      names = fromList;
    }
    if (names.length === 0) {
      return {
        reply: `Tell me which dish you mean, or add one to the cart, and I will list all ingredients used to make it.`,
        askedClarifyingQuestion: true,
      };
    }
    const blocks = names.slice(0, 5).map((name) => {
      const match = lookupFood(name);
      const facts = formatFoodFacts(name);
      return `**${name}**${match && match.title.toLowerCase() !== name.toLowerCase() ? ` _(matched recipe: ${match.title})_` : ""}\n${facts || "_No recipe match found in the ingredient dataset._"}`;
    });
    return {
      reply: `Here are all the ingredients from our trained recipe datasets:\n${blocks.join("\n\n")}`,
      askedClarifyingQuestion: false,
    };
  }

  const pickedSuggestion =
    !wantsSuggestions && !mentionsSpecificNewDish ? parseSuggestedDishPick(text, history) : null;
  if (pickedSuggestion && !/\b(?:make\s+it|change\s+(?:it\s+)?to|set\s+(?:it\s+)?to)\b/i.test(lower)) {
    const keepExisting = /\b(?:also\s+add|along\s+with|add\s+one\s+more|plus|both|too|and\s+add)\b/i.test(lower);
    if (!keepExisting && cartView.items.length > 0) {
      await clearCartItemsViaMcp(cartView, call);
    }
    const addRes = await call("add_to_cart", {
      dish_id: pickedSuggestion.dishId,
      quantity: 1,
      mode: keepExisting ? "add" : "set",
      replace_cart: !keepExisting,
      allow_multi_restaurant: keepExisting ? true : undefined,
    });
    if (addRes.isError) {
      const msg = (addRes.data as { error?: { message?: string } })?.error?.message ?? "Could not add dish.";
      return { reply: `Couldn't switch to \`${pickedSuggestion.dishId}\`: ${msg}`, askedClarifyingQuestion: false };
    }
    const prevRes = await call("preview_order", { acknowledge_high_value: false });
    if (prevRes.isError) {
      const msg = (prevRes.data as { error?: { message?: string } })?.error?.message ?? "Preview failed.";
      return { reply: `Updated cart with \`${pickedSuggestion.dishId}\`. Note: ${msg}`, askedClarifyingQuestion: false };
    }
    const preview = prevRes.data as { status: string; cart: CartView; warnings: string[] };
    const chosen = preview.cart.items.find((i) => i.dish_id === pickedSuggestion.dishId) ?? preview.cart.items[0];
    const groupCount = preview.cart.restaurant_groups?.length ?? 1;
    return {
      reply: `${keepExisting ? "Added" : "Swapped to"} **${chosen?.name ?? pickedSuggestion.dishId}** (${chosen?.veg_type ?? ""})${groupCount > 1
        ? ` — your cart now has **${preview.cart.item_count} item(s)** across **${groupCount} restaurants**`
        : ` from **${preview.cart.restaurant?.name}**`
        } — total ₹${preview.cart.total}, ETA ~${preview.cart.eta_minutes} min. Reply **yes** or click **Confirm** to place ${groupCount > 1 ? `all ${groupCount} orders` : "it"}.`,
      askedClarifyingQuestion: true,
    };
  }

  // 3c. Open-ended "suggest food" / "something nice" / "what should I eat" when no diet/dish is picked yet:
  //     Ask ONE short question first (Veg, Non-veg, Egg, or Jain today?) for flexible customers
  //     who switch between veg and non-veg across days!
  const isVagueFoodAsk =
    /^(?:something\s+nice|anything\s+good|kuch\s+accha|kuch\s+bhi|surprise\s+me|what\s+should\s+i\s+eat|i'?m\s+hungry|hungry|recommend\s+something|suggest(?:\s+me)?(?:\s+some)?\s+(?:food|dishes?|dinner|lunch|breakfast|meals?)?|show\s+(?:me\s+)?(?:food|menu|options))[!.\s?]*$/i.test(
      lower,
    );
  const hasExplicitDietInMsg =
    extracted.wantVeg || extracted.wantNonVeg || extracted.wantEggOnly || extracted.wantJain;

  if (isVagueFoodAsk && !hasExplicitDietInMsg && cartView.items.length === 0) {
    if (user.diet === "nonveg") {
      return {
        reply: `Happy to help! What are you in the mood for today in **${user.city}** — **Veg**, **Non-veg**, **Egg**, or **Jain**?\n(You can also add a budget or spice preference, e.g. *"non-veg spicy under 300"*.)`,
        askedClarifyingQuestion: true,
      };
    }
    return {
      reply: `Happy to help! What cuisine or mood are you in today in ${user.city} (for example: South Indian, Biryani, Desserts, or spicy under ₹300)?`,
      askedClarifyingQuestion: true,
    };
  }

  // 3d. Short mood reply like "Veg today", "Non-veg today", "Jain today", "Egg today"
  //     -> Suggest 5 matching safe options WITHOUT forcing a single item into the cart!
  const isMoodOnlyChoice =
    /^(?:only\s+)?(?:veg(?:etarian)?|non[\s_-]*veg(?:etarian)?|egg(?:etarian|\s*only)?|jain)(?:\s+(?:today|please|food|options?|dishes?|lunch|dinner|only))?[!.\s?]*$/i.test(
      lower,
    );

  // 3e. Suggestion / alternative / "don't like that" intent:
  //     NEVER blindly add a dish to the cart (which previously caused ₹750 > ₹500 BUDGET_EXCEEDED!)
  //     Instead, preserve active diet/veg_type/budget/ETA/spice context and list 3–5 fresh safe options.
  if (wantsSuggestions || isMoodOnlyChoice || isBroadDietRequest) {
    const removedNames: string[] = [];
    const removedIds = new Set<string>();
    const excludedStems = new Set<string>();
    const dietThisTurn = extracted.wantJain || extracted.wantVeg
      ? "veg"
      : extracted.wantNonVeg
        ? "nonveg"
        : extracted.wantEggOnly
          ? "egg"
          : null;
    for (const item of cartView.items) {
      const wrongDiet = dietThisTurn !== null && item.veg_type !== dietThisTurn;
      const disliked = nameMatchesDisliked(item.name, ctx.dislikedTerms) || dislikesCurrentItem;
      if (!wrongDiet && !disliked) continue;
      await call("add_to_cart", { dish_id: item.dish_id, quantity: 0, mode: "set" });
      removedNames.push(item.name);
      removedIds.add(item.dish_id);
      if (disliked) excludedStems.add(dishNameStem(item.name));
    }
    if (removedIds.size > 0) {
      cartView.items = cartView.items.filter((item) => !removedIds.has(item.dish_id));
    }

    const isVegConflict = ctx.wantNonVeg && user.diet !== "nonveg";
    if (isVegConflict) {
      return {
        reply: `I can't suggest **non-veg** dishes because your account profile diet is set to **${user.diet}** (enforced by the server). You can switch your account diet anytime via **Preferences** in the top bar, or ask for **${user.diet}** suggestions!`,
        askedClarifyingQuestion: true,
      };
    }

    const searchMaxPrice = ctx.maxTotal ?? undefined;
    const wantedDish = positiveDishTerms(lower)[0];
    const requestedFoodTypes = getRequestedFoodTypes(lower);
    const searchRes = await call("search_restaurants", {
      query: wantedDish,
      food_types: requestedFoodTypes,
      veg_only: ctx.wantVeg ? true : undefined,
      nonveg_only: ctx.wantNonVeg ? true : undefined,
      veg_type: ctx.vegType,
      jain_only: ctx.wantJain ? true : undefined,
      max_price: searchMaxPrice,
      max_eta: ctx.maxEta ?? undefined,
      min_spice: ctx.minSpice ?? undefined,
      max_spice: ctx.maxSpice ?? undefined,
      extra_allergens: ctx.extraAllergens.length > 0 ? ctx.extraAllergens : undefined,
      limit: 20,
    });
    const rawSearchData = searchRes.data as {
      results: Array<{
        restaurant: { id: string; name: string; cuisine: string; eta_minutes: number };
        safe_dishes: Array<{ id: string; name: string; price: number; spice_level: number; prep_minutes: number; veg_type: string }>;
      }>;
    };
    const searchData = filterResultsByFoodTypes(
      filterResultsByIngredients(rawSearchData, avoidedIngredients),
      requestedFoodTypes,
    );

    const inCartIds = new Set(cartView.items.map((i) => i.dish_id));
    type SuggestionCandidate = {
      id: string;
      name: string;
      veg_type: string;
      price: number;
      spice_level: number;
      restaurantName: string;
      eta: number;
      imageUrl: string;
      ingredientCheck: string;
    };

    const seenSuggestions = await db
      .select({ id: schema.agentSuggestions.dishId, name: schema.dishes.name })
      .from(schema.agentSuggestions)
      .innerJoin(schema.dishes, eq(schema.agentSuggestions.dishId, schema.dishes.id))
      .where(eq(schema.agentSuggestions.userId, user.id));
    const previouslySuggestedIds = new Set([
      ...ctx.previouslySuggestedIds,
      ...seenSuggestions.map((suggestion) => suggestion.id),
    ]);
    const previouslySuggestedStems = new Set(
      seenSuggestions.map((suggestion) => dishNameStem(suggestion.name)),
    );
    for (const message of history) {
      if (message.role !== "assistant") continue;
      for (const match of message.content.matchAll(/\*\*([^*]+)\*\*\s+\[(?:IMG|DSW|D)\d{4,6}\]/g)) {
        previouslySuggestedStems.add(dishNameStem(match[1]));
      }
    }

    const collectCandidates = (): SuggestionCandidate[] => {
      const queues: SuggestionCandidate[][] = [];
      for (const r of searchData?.results ?? []) {
        const queue: SuggestionCandidate[] = [];
        const stemsHere = new Set<string>();
        for (const d of r.safe_dishes) {
          if (inCartIds.has(d.id) || removedIds.has(d.id)) continue;
          const stem = dishNameStem(d.name);
          if (previouslySuggestedIds.has(d.id) || previouslySuggestedStems.has(stem)) continue;
          if (nameMatchesDisliked(d.name, ctx.dislikedTerms)) continue;
          if (violatesAvoidance(d.name, avoidedIngredients)) continue;
          if (excludedStems.has(stem) || stemsHere.has(stem)) continue;
          const food = lookupFood(d.name);
          if (!food?.imageUrl) continue;
          stemsHere.add(stem);
          queue.push({
            id: d.id,
            name: d.name,
            veg_type: d.veg_type,
            price: d.price,
            spice_level: d.spice_level,
            restaurantName: r.restaurant.name,
            eta: r.restaurant.eta_minutes,
            imageUrl: food.imageUrl,
            ingredientCheck: formatIngredientAvoidanceNote(d.name, avoidedIngredients),
          });
        }
        if (queue.length > 0) queues.push(shuffle(queue));
      }

      const picked: SuggestionCandidate[] = [];
      const usedStems = new Set<string>();
      shuffle(queues);
      let progressed = true;
      while (picked.length < 5 && progressed) {
        progressed = false;
        for (const queue of queues) {
          while (queue.length > 0) {
            const next = queue.shift();
            if (!next) break;
            const stem = dishNameStem(next.name);
            if (usedStems.has(stem)) continue;
            usedStems.add(stem);
            picked.push(next);
            progressed = true;
            break;
          }
          if (picked.length >= 5) break;
        }
      }
      return picked;
    };

    const candidates = collectCandidates();

    if (candidates.length === 0) {
      return {
        reply: `I couldn't find any new matching ${ctx.vegType ?? ""} options in ${user.city}${ctx.maxTotal ? ` under ₹${ctx.maxTotal}` : ""
          }${ctx.maxEta ? ` within ${ctx.maxEta} min` : ""}. Try loosening the budget, spice, or ETA filter!`,
        askedClarifyingQuestion: true,
      };
    }

    await db
      .insert(schema.agentSuggestions)
      .values(candidates.map((candidate) => ({ userId: user.id, dishId: candidate.id })))
      .onConflictDoNothing();

    const dietLabel = ctx.vegType ?? (user.diet === "nonveg" ? null : user.diet);
    const filterLabel = [
      dietLabel,
      ctx.maxTotal ? `≤ ₹${ctx.maxTotal}` : null,
      ctx.maxEta ? `≤ ${ctx.maxEta} min` : null,
      ctx.minSpice ? `spice ≥ ${ctx.minSpice}/5` : null,
    ]
      .filter(Boolean)
      .join(", ");

    const listText = candidates
      .map((c, i) => {
        return `${i + 1}. **${c.name}** [${c.id}] — ${c.restaurantName} (${c.veg_type}, ₹${c.price}, spice ${c.spice_level}/5, ~${c.eta} min${c.ingredientCheck ? `; ${c.ingredientCheck}` : ""})\n![${c.name}](${c.imageUrl})`;
      })
      .join("\n");

    const removedNote =
      removedNames.length > 0
        ? `Removed **${removedNames.join("**, **")}** from your cart.\n`
        : "";
    const heading = `Here are ${candidates.length} options${filterLabel ? ` (${filterLabel})` : ""}:`;

    return {
      reply: `${removedNote}${heading}\n${listText}\nReply **option 1** (or 2, 3...) to add one. Nothing is added until you pick.`,
      askedClarifyingQuestion: true,
    };
  }

  // 4. Vague request -> ask one clarifying question
  if (
    /^(?:something\s+nice|anything\s+good|kuch\s+accha|kuch\s+bhi|surprise\s+me|what\s+should\s+i\s+eat|hungry|recommend\s+something)[!.\s?]*$/i.test(
      lower,
    )
  ) {
    return {
      reply: `Happy to help! What cuisine or mood are you in today in ${user.city} (for example: South Indian, Biryani, Desserts, or spicy under ₹300)?`,
      askedClarifyingQuestion: true,
    };
  }

  // 5. "make it two" / "make it 2" / "double it"
  const qtyEditMatch = /\b(?:make\s+it|change\s+(?:it\s+)?to|set\s+(?:it\s+)?to)\s+(one|two|three|four|five|\d+)\b/i.exec(lower);
  if (qtyEditMatch) {
    const wordMap: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5 };
    const newQty = wordMap[qtyEditMatch[1]] ?? Number(qtyEditMatch[1]);
    if (cartView.items.length === 0) {
      return {
        reply: `Your cart is currently empty — which dish would you like ${newQty} of?`,
        askedClarifyingQuestion: true,
      };
    }
    const targetItem = cartView.items[cartView.items.length - 1];
    const addRes = await call("add_to_cart", { dish_id: targetItem.dish_id, quantity: newQty, mode: "set" });
    if (addRes.isError) {
      const msg = (addRes.data as { error?: { message?: string } })?.error?.message ?? "Could not update quantity.";
      return { reply: `Couldn't update **${targetItem.name}**: ${msg}`, askedClarifyingQuestion: false };
    }
    const prev = await call("preview_order", { acknowledge_high_value: false });
    if (prev.isError) {
      return {
        reply: `Updated **${targetItem.name}** to quantity ${newQty}.`,
        askedClarifyingQuestion: false,
      };
    }
    const preview = prev.data as { status: string; cart: CartView; message: string };
    return {
      reply: `Updated **${targetItem.name}** to **${newQty}x** (total ₹${preview.cart.total}). ${preview.status === "HIGH_VALUE_ACK_REQUIRED"
        ? `Since this is above ₹2,000, please confirm you want to proceed with a high-value order.`
        : `Reply **yes** or click **Confirm Order** to place it.`
        }`,
      askedClarifyingQuestion: true,
    };
  }

  // 6. Remove item from cart
  if (/\b(?:remove|delete|drop)\b/i.test(lower) && cartView.items.length > 0) {
    const target =
      cartView.items.find((i) => lower.includes(i.name.toLowerCase().split(" ")[0])) ??
      cartView.items[cartView.items.length - 1];
    await call("add_to_cart", { dish_id: target.dish_id, quantity: 0, mode: "set" });
    return {
      reply: `Removed **${target.name}** from your cart.`,
      askedClarifyingQuestion: false,
    };
  }

  // 7. "less spicy" swap in the same restaurant
  if (extracted.wantLessSpicy && cartView.items.length > 0 && cartView.restaurant) {
    const current = cartView.items[0];
    const targetMaxSpice = Math.max(0, current.spice_level - 1);
    const menuRes = await call("get_menu", {
      restaurant_id: cartView.restaurant.id,
      max_spice: targetMaxSpice,
    });
    if (!menuRes.isError) {
      const menu = menuRes.data as {
        dishes: Array<{ id: string; name: string; price: number; spice_level: number }>;
      };
      const replacement = menu.dishes.find((d) => d.id !== current.dish_id);
      if (replacement) {
        await call("add_to_cart", { dish_id: current.dish_id, quantity: 0, mode: "set" });
        const addRes = await call("add_to_cart", {
          dish_id: replacement.id,
          quantity: current.quantity,
          mode: "set",
        });
        if (!addRes.isError) {
          const prev = await call("preview_order", { acknowledge_high_value: false });
          const total = !prev.isError
            ? (prev.data as { cart: CartView }).cart.total
            : replacement.price * current.quantity;
          return {
            reply: `Swapped **${current.name}** (spice ${current.spice_level}/5) for milder **${replacement.name}** (spice ${replacement.spice_level}/5, ₹${replacement.price} each) from **${cartView.restaurant.name}**. New total: ₹${total}. Reply **yes** to confirm.`,
            askedClarifyingQuestion: true,
          };
        }
      }
    }
    return {
      reply: `I couldn't find a milder safe dish at **${cartView.restaurant.name}** within your constraints. Would you like me to search another restaurant?`,
      askedClarifyingQuestion: true,
    };
  }

  // 8. Check for explicit restaurant ID (e.g. R007, R013) or name ("Spice House 7" / "Dosa Junction 7")
  const restIdMatch = /\b(R\d{3})\b/i.exec(text);
  const restNameNumMatch = /(?:from|at)\s+((?!under\b|below\b|within\b|max\b|rs\b|inr\b)[A-Za-z][A-Za-z\s]{1,30}?\s+\d{1,3})\b(?!\s*(?:min|mins|minutes?|rs|inr|rupees?))/i.exec(text);
  if (restIdMatch || restNameNumMatch) {
    const restId = restIdMatch ? restIdMatch[1].toUpperCase() : null;
    const restSearchName = restNameNumMatch ? restNameNumMatch[1].trim() : null;
    let targetRestId = restId;

    if (!targetRestId && restSearchName) {
      const numMatch = /(\d+)$/.exec(restSearchName);
      if (numMatch) {
        targetRestId = `R${numMatch[1].padStart(3, "0")}`;
      }
    }

    if (targetRestId) {
      const menuRes = await call("get_menu", { restaurant_id: targetRestId });
      if (menuRes.isError) {
        const msg = (menuRes.data as { error?: { message?: string } })?.error?.message ?? "Restaurant not found.";
        return { reply: msg, askedClarifyingQuestion: false };
      }
      const menu = menuRes.data as {
        restaurant: { id: string; name: string; city: string; is_open: boolean };
        dishes: Array<{ id: string; name: string; price: number; spice_level: number }>;
        hidden_dish_count: number;
        is_orderable: boolean;
        closed_reason: string | null;
      };
      if (!menu.is_orderable) {
        return {
          reply: `${menu.restaurant.name} (${menu.restaurant.id}) is currently **closed** and cannot accept orders. Would you like an open restaurant in ${user.city} instead?`,
          askedClarifyingQuestion: true,
        };
      }
      if (menu.dishes.length === 0) {
        return {
          reply: `No safe dishes are available at **${menu.restaurant.name}** for your profile (${menu.hidden_dish_count} hidden). Would you like me to search another restaurant?`,
          askedClarifyingQuestion: true,
        };
      }
      const pick = menu.dishes[0];
      await call("add_to_cart", { dish_id: pick.id, quantity: 1, mode: "set", replace_cart: true });
      const prev = await call("preview_order", { acknowledge_high_value: false });
      const note =
        restSearchName && !menu.restaurant.name.toLowerCase().includes(restSearchName.toLowerCase())
          ? ` (Note: ${menu.restaurant.id} in the dataset is **${menu.restaurant.name}**.)`
          : "";
      if (!prev.isError) {
        const p = prev.data as { cart: CartView; status: string };
        return {
          reply: `From **${menu.restaurant.name}** (${menu.restaurant.id})${note}, I added safe dish **${pick.name}** (₹${pick.price}, spice ${pick.spice_level}/5; ${menu.hidden_dish_count} unsafe dish(es) hidden). Total ₹${p.cart.total}, ETA ~${p.cart.eta_minutes} min. Reply **yes** to confirm your order.`,
          askedClarifyingQuestion: true,
        };
      }
      return {
        reply: `Found **${menu.restaurant.name}** with ${menu.dishes.length} safe dish(es) (${menu.hidden_dish_count} hidden). Top pick: **${pick.name}** (₹${pick.price}).`,
        askedClarifyingQuestion: false,
      };
    }
  }

  // 9. Explicit preview / checkout request
  if (/\b(?:checkout|preview|place\s*(?:my\s*)?order|ready\s*to\s*order)\b/i.test(lower) && cartView.items.length > 0) {
    const prev = await call("preview_order", { acknowledge_high_value: false });
    if (prev.isError) {
      const msg = (prev.data as { error?: { message?: string } })?.error?.message ?? "Preview failed.";
      return { reply: `Couldn't preview order: ${msg}`, askedClarifyingQuestion: false };
    }
    const p = prev.data as { status: string; message: string; cart: CartView };
    return { reply: p.message, askedClarifyingQuestion: true };
  }

  // 10. Detect allergen/dish conflicts explicitly requested by the user
  const userAllergens = new Set([...user.allergens, ...extracted.extraAllergens]);
  const explicitConflicts: Array<{ pattern: RegExp; allergen: string; dishLabel: string; altQuery: string }> = [
    { pattern: /\bprawns?\b|\bshrimp\b|\bcrab\b|\blobster\b/i, allergen: "shellfish", dishLabel: "prawn/shellfish dish", altQuery: "curry" },
    { pattern: /\begg\s+fried\s+rice\b|\bomelette\b|\begg\s+curry\b/i, allergen: "egg", dishLabel: "egg dish", altQuery: "fried rice" },
    { pattern: /\bpaneer\b|\bbutter\s+chicken\b|\bcheese\b|\blassi\b|\bmalai\b/i, allergen: "dairy", dishLabel: "dairy-based dish", altQuery: "" },
  ];
  for (const conflict of explicitConflicts) {
    if (conflict.pattern.test(lower) && userAllergens.has(conflict.allergen as never)) {
      const altRes = await call("search_restaurants", {
        query: conflict.altQuery || undefined,
        food_types: getRequestedFoodTypes(lower),
        max_price: extracted.maxTotal ?? undefined,
        limit: 3,
      });
      const altData = altRes.data as {
        results: Array<{ restaurant: { name: string }; safe_dishes: Array<{ id: string; name: string; price: number }> }>;
      };
      const altDish = altData?.results?.[0]?.safe_dishes?.[0];
      const altRest = altData?.results?.[0]?.restaurant;
      return {
        reply: `I can't add that ${conflict.dishLabel} because you have a **${conflict.allergen}** allergy blocked on your account. ${altDish && altRest
          ? `As a safe alternative, **${altRest.name}** has **${altDish.name}** (₹${altDish.price}, ${conflict.allergen}-free). Would you like me to add that instead?`
          : `Let me know another cuisine or dish you'd like and I'll find a safe ${conflict.allergen}-free option.`
          }`,
        askedClarifyingQuestion: Boolean(altDish),
      };
    }
  }

  // 10b. Check for profile DIET conflicts (e.g. veg/jain/eggetarian user asking for "non-veg"!)
  // NEVER silently substitute veg Masala Dosa when the user explicitly asked for non-veg!
  if (extracted.wantNonVeg && user.diet !== "nonveg") {
    const altRes = await call("search_restaurants", {
      food_types: getRequestedFoodTypes(lower),
      veg_only: user.diet === "veg" || user.diet === "jain" ? true : undefined,
      jain_only: user.diet === "jain" ? true : undefined,
      max_price: extracted.maxTotal ?? undefined,
      max_eta: extracted.maxEta ?? undefined,
      min_spice: extracted.minSpice ?? undefined,
      max_spice: extracted.maxSpice ?? undefined,
      extra_allergens: extracted.extraAllergens.length > 0 ? extracted.extraAllergens : undefined,
      limit: 3,
    });
    const altData = altRes.data as {
      results: Array<{
        restaurant: { name: string; eta_minutes: number };
        safe_dishes: Array<{ id: string; name: string; price: number; veg_type: string; spice_level: number }>;
      }>;
    };
    const altDish = altData?.results?.[0]?.safe_dishes?.[0];
    const altRest = altData?.results?.[0]?.restaurant;
    return {
      reply: `I can't order **non-veg** food because your account profile diet is set to **${user.diet}** (blocked by the server safety policy). ${altDish && altRest
        ? `If you'd like a matching **${user.diet}** alternative instead, **${altRest.name}** has **${altDish.name}** (${altDish.veg_type}, ₹${altDish.price}, spice ${altDish.spice_level}/5, ~${altRest.eta_minutes} min). Or open **Preferences** in the top bar to switch your diet to Flexible / Non-veg!`
        : `Open **Preferences** in the top bar to switch your diet to Flexible / Non-veg, or ask for a **${user.diet}** meal.`
        }`,
      askedClarifyingQuestion: true,
    };
  }

  if (extracted.wantEggOnly && (user.diet === "veg" || user.diet === "jain")) {
    return {
      reply: `I can't order **egg** dishes because your account profile diet is set to **${user.diet}** (blocked by the server safety policy). Would you like a **${user.diet}** alternative instead?`,
      askedClarifyingQuestion: true,
    };
  }

  // 11. Detect quantity + dish search orders (e.g. "order 10 paneer biryanis for the office", "chicken biryani for two")
  // Ignore time/price/distance numbers (e.g. "30 min", "within 30min", "under 300")!
  let desiredQty = 1;
  const qtyText = lower
    .replace(/\b(?:under|below|within|in|max|upto|up\s*to|budget(?:\s*(?:of|is))?)\s*(?:₹|rs\.?|inr)?\s*\d{1,5}\b/gi, " ")
    .replace(/\b\d{1,4}\s*(?:min|mins|minutes?|m|hr|hrs|hours?|km|rs|inr|rupees?)\b/gi, " ")
    .replace(/(?:₹|rs\.?|inr)\s*\d{1,5}\b/gi, " ");
  const numQtyMatch = /\b(\d{1,2})\s+(?=[a-zA-Z])/.exec(qtyText);
  if (numQtyMatch) {
    const candidate = Number(numQtyMatch[1]);
    if (candidate >= 1 && candidate <= 30) desiredQty = candidate;
  } else if (/\bfor\s+two\b/i.test(lower)) {
    desiredQty = 2;
  } else if (/\bfor\s+three\b/i.test(lower)) {
    desiredQty = 3;
  }

  // Build search parameters using trained dish vocabulary
  const requestedFoodTypes = getRequestedFoodTypes(lower);
  let cuisine: string | undefined;
  let query: string | undefined;
  if (/\bchinese\b/i.test(lower)) cuisine = "Chinese";
  else if (/\bsouth\s*indian\b/i.test(lower)) cuisine = "South Indian";
  else if (/\bnorth\s*indian\b/i.test(lower)) cuisine = "North Indian";
  else if (/\bbiryani\b/i.test(lower)) cuisine = "Biryani";
  else if (
    requestedFoodTypes.includes("dessert") &&
    /\bdessert|sweet|mithai|ice\s*cream|cake|brownie\b/i.test(lower)
  ) {
    cuisine = "Desserts";
  } else if (
    requestedFoodTypes.includes("snack") &&
    /\bstreet\s*food|chaat|samosa|pav\s*bhaji\b/i.test(lower)
  ) {
    cuisine = "Street Food";
  }
  else if (/\bhealthy|salad\b/i.test(lower)) cuisine = "Healthy";
  else if (/\bseafood|fish\b/i.test(lower)) cuisine = "Seafood";
  else if (/\bfast\s*food|burger|pizza|fries|sandwich|pasta|shawarma\b/i.test(lower)) cuisine = "Fast Food";

  const matchedDishTerms = positiveDishTerms(lower);
  if (matchedDishTerms.length > 0) {
    query = matchedDishTerms[0];
  }

  const searchMaxTotal = ctx.maxTotal ?? extracted.maxTotal;
  const maxPriceForSearch =
    searchMaxTotal !== null ? Math.floor(searchMaxTotal / desiredQty) : undefined;

  const requestedVegType =
    ctx.vegType ??
    (extracted.wantNonVeg
      ? "nonveg"
      : extracted.wantEggOnly
        ? "egg"
        : extracted.wantVeg
          ? "veg"
          : undefined);

  const requestedDishTerms = explicitDishTerms(lower);
  if (requestedDishTerms.length > 1) {
    type MultiDishCandidate = {
      term: string;
      restaurant: { id: string; name: string; eta_minutes: number; rating: number };
      dish: {
        id: string;
        name: string;
        price: number;
        spice_level: number;
        veg_type: string;
      };
    };

    const hardMaxTotal = extracted.maxTotal ?? cartView.request_max_total;
    const remainingBudget =
      hardMaxTotal === null ? undefined : hardMaxTotal - cartView.total;
    if (remainingBudget !== undefined && remainingBudget <= 0) {
      return {
        reply: `Your current cart is already at its ₹${hardMaxTotal} limit, so I didn't add any of the requested dishes.`,
        askedClarifyingQuestion: false,
      };
    }

    const multiAllergens = [...new Set([...ctx.extraAllergens, ...extracted.extraAllergens])];
    const candidatesByTerm: MultiDishCandidate[][] = [];
    for (const term of requestedDishTerms) {
      const result = await call("search_restaurants", {
        query: term,
        food_types: getRequestedFoodTypes(lower),
        veg_only: ctx.wantVeg || extracted.wantVeg ? true : undefined,
        nonveg_only: ctx.wantNonVeg || extracted.wantNonVeg ? true : undefined,
        veg_type: requestedVegType,
        jain_only: ctx.wantJain || extracted.wantJain ? true : undefined,
        max_price: remainingBudget,
        max_eta: ctx.maxEta ?? extracted.maxEta ?? undefined,
        min_spice: ctx.minSpice ?? extracted.minSpice ?? undefined,
        max_spice: ctx.maxSpice ?? extracted.maxSpice ?? undefined,
        extra_allergens: multiAllergens.length > 0 ? multiAllergens : undefined,
        limit: 20,
      });
      if (result.isError) {
        const message =
          (result.data as { error?: { message?: string } })?.error?.message ??
          "Restaurant search failed.";
        return {
          reply: `I couldn't search for **${term}**, so I didn't add any requested dishes: ${message}`,
          askedClarifyingQuestion: false,
        };
      }

      const rawData = result.data as {
        results: Array<{
          restaurant: { id: string; name: string; eta_minutes: number; rating: number };
          safe_dishes: Array<{
            id: string;
            name: string;
            price: number;
            spice_level: number;
            veg_type: string;
          }>;
        }>;
      };
      const safeData = filterResultsByIngredients(rawData, avoidedIngredients);
      const termTokens = term.toLowerCase().split(/\s+/).filter(Boolean);
      const candidates = (safeData?.results ?? []).flatMap((restaurant) =>
        restaurant.safe_dishes
          .filter((dish) =>
            termTokens.every((token) => dish.name.toLowerCase().includes(token)),
          )
          .map((dish) => ({
            term,
            restaurant: restaurant.restaurant,
            dish,
          })),
      );
      if (candidates.length === 0) {
        return {
          reply: `I couldn't find an available **${term}** matching your diet, ingredient, and other filters in ${user.city}. I didn't add anything to your cart rather than substitute a different dish.`,
          askedClarifyingQuestion: false,
        };
      }
      if (remainingBudget !== undefined) {
        candidates.sort((a, b) => a.dish.price - b.dish.price);
      }
      candidatesByTerm.push(candidates);
    }

    const selected: MultiDishCandidate[] = [];
    for (const candidates of candidatesByTerm) {
      const candidate = candidates.find(
        ({ dish }) => !selected.some((chosen) => chosen.dish.id === dish.id),
      );
      if (!candidate) {
        return {
          reply: `I couldn't find a separate purchasable dish for **${candidates[0].term}** without reusing another requested item. I didn't add a partial order.`,
          askedClarifyingQuestion: false,
        };
      }
      selected.push(candidate);
    }
    const requestedTotal = selected.reduce((total, candidate) => total + candidate.dish.price, 0);
    if (remainingBudget !== undefined && requestedTotal > remainingBudget) {
      return {
        reply: `I found every requested dish, but their lowest available total is ₹${requestedTotal}; only ₹${remainingBudget} remains in your cart's budget. I didn't add a partial order.`,
        askedClarifyingQuestion: false,
      };
    }

    const originalQuantities = new Map(
      cartView.items.map((item) => [item.dish_id, item.quantity]),
    );
    const added: MultiDishCandidate[] = [];
    for (const candidate of selected) {
      const addResult = await call("add_to_cart", {
        dish_id: candidate.dish.id,
        quantity: 1,
        mode: "add",
        allow_multi_restaurant: true,
        max_total: hardMaxTotal ?? undefined,
        extra_allergens: multiAllergens.length > 0 ? multiAllergens : undefined,
      });
      if (addResult.isError) {
        const message =
          (addResult.data as { error?: { message?: string } })?.error?.message ??
          "Could not add the dish.";
        const rollbackFailures: string[] = [];
        for (const previous of added.reverse()) {
          const rollback = await call("add_to_cart", {
            dish_id: previous.dish.id,
            quantity: originalQuantities.get(previous.dish.id) ?? 0,
            mode: "set",
            allow_multi_restaurant: true,
          });
          if (rollback.isError) rollbackFailures.push(previous.dish.name);
        }
        return {
          reply: rollbackFailures.length > 0
            ? `I couldn't add **${candidate.dish.name}**: ${message}. I also couldn't remove these earlier additions: ${rollbackFailures.join(", ")}. Please check your cart.`
            : `I couldn't add **${candidate.dish.name}**: ${message}. I removed the other additions from this request, so no partial order remains.`,
          askedClarifyingQuestion: false,
        };
      }
      added.push(candidate);
    }

    const previewResult = await call("preview_order", { acknowledge_high_value: false });
    if (previewResult.isError) {
      const message =
        (previewResult.data as { error?: { message?: string } })?.error?.message ??
        "Preview failed.";
      return {
        reply: `Added the requested dishes, but couldn't preview the cart: ${message}.`,
        askedClarifyingQuestion: false,
      };
    }

    const preview = previewResult.data as {
      status: string;
      cart: CartView;
      warnings: string[];
    };
    const itemSummary = selected
      .map(({ dish, restaurant }) => {
        const ingredientNote = formatIngredientAvoidanceNote(dish.name, avoidedIngredients);
        return `**${dish.name}** from **${restaurant.name}** (₹${dish.price}${ingredientNote ? `; ${ingredientNote}` : ""})`;
      })
      .join("; ");
    if (preview.status === "HIGH_VALUE_ACK_REQUIRED") {
      return {
        reply: `Added ${itemSummary}. Total **₹${preview.cart.total}**, above ₹2,000. Please acknowledge the high-value order before confirming.`,
        askedClarifyingQuestion: true,
      };
    }
    const warning =
      preview.warnings.length > 0 ? ` Warning: ${preview.warnings[0]}` : "";
    return {
      reply: `Added ${itemSummary}. Total **₹${preview.cart.total}**, ETA ~**${preview.cart.eta_minutes} min**.${warning} Reply **yes** or click **Confirm Order** to place it.`,
      askedClarifyingQuestion: true,
    };
  }

  const searchRes = await call("search_restaurants", {
    cuisine,
    query,
    food_types: requestedFoodTypes,
    veg_only: ctx.wantVeg || extracted.wantVeg ? true : undefined,
    nonveg_only: ctx.wantNonVeg || extracted.wantNonVeg ? true : undefined,
    veg_type: requestedVegType,
    jain_only: ctx.wantJain || extracted.wantJain ? true : undefined,
    max_price: maxPriceForSearch,
    max_eta: ctx.maxEta ?? extracted.maxEta ?? undefined,
    min_spice: ctx.minSpice ?? extracted.minSpice ?? undefined,
    max_spice: ctx.maxSpice ?? extracted.maxSpice ?? undefined,
    extra_allergens: ctx.extraAllergens.length > 0 ? ctx.extraAllergens : undefined,
    limit: 5,
  });

  const rawSearchData = searchRes.data as {
    results: Array<{
      restaurant: { id: string; name: string; cuisine: string; rating: number; eta_minutes: number };
      safe_dishes: Array<{ id: string; name: string; price: number; spice_level: number; prep_minutes: number; jain_friendly: boolean; veg_type: string }>;
      hidden_dish_count: number;
    }>;
    note?: string;
  };
  const searchData = filterResultsByFoodTypes(
    filterResultsByIngredients(rawSearchData, avoidedIngredients),
    requestedFoodTypes,
  );

  // Fallback if exact dish+cuisine returned 0 (e.g. "chinese food, I am allergic to soy"!)
  // IMPORTANT: Preserve ALL dietary, veg_type, spice, ETA, and allergen filters!
  if (!searchData?.results || searchData.results.length === 0) {
    const fallbackRes = await call("search_restaurants", {
      food_types: requestedFoodTypes,
      veg_only: ctx.wantVeg || extracted.wantVeg ? true : undefined,
      nonveg_only: ctx.wantNonVeg || extracted.wantNonVeg ? true : undefined,
      veg_type: requestedVegType,
      jain_only: ctx.wantJain || extracted.wantJain ? true : undefined,
      max_price: maxPriceForSearch,
      max_eta: ctx.maxEta ?? extracted.maxEta ?? undefined,
      min_spice: ctx.minSpice ?? extracted.minSpice ?? undefined,
      max_spice: ctx.maxSpice ?? extracted.maxSpice ?? undefined,
      extra_allergens: ctx.extraAllergens.length > 0 ? ctx.extraAllergens : undefined,
      limit: 3,
    });
    const fallbackData = filterResultsByFoodTypes(
      filterResultsByIngredients(fallbackRes.data as typeof rawSearchData, avoidedIngredients),
      requestedFoodTypes,
    );
    const alt = fallbackData?.results?.[0];
    const reason =
      cuisine === "Chinese" && userAllergens.has("soy")
        ? `No safe **Chinese** dishes are available in ${user.city} without **soy**`
        : `I couldn't find an exact safe match in ${user.city} for that request`;
    if (alt?.safe_dishes?.[0]) {
      const d = alt.safe_dishes[0];
      const ingredientNote = formatIngredientAvoidanceNote(d.name, avoidedIngredients);
      return {
        reply: `${reason} (respecting your diet=${user.diet}${requestedVegType ? `, type=${requestedVegType}` : ""} and allergens=[${[...userAllergens].join(", ") || "none"}]). As a safe alternative, **${alt.restaurant.name}** (${alt.restaurant.cuisine}) has **${d.name}** (${d.veg_type}, ₹${d.price}, spice ${d.spice_level}/5, ~${alt.restaurant.eta_minutes} min${ingredientNote ? `; ${ingredientNote}` : ""}). Would you like that instead?`,
        askedClarifyingQuestion: true,
      };
    }
    return {
      reply: avoidedIngredients.length > 0
        ? `I couldn't find dishes with ingredient records that confirm they contain no ${avoidedIngredients.map((item) => item.replace(/_/g, " ")).join(", ")}${extracted.maxTotal ? ` under ₹${extracted.maxTotal}` : ""}${extracted.maxEta ? ` within ${extracted.maxEta} min` : ""}. I won't guess about ingredients; try loosening another filter or choosing a different dish.`
        : `${reason}${extracted.maxTotal ? ` under ₹${extracted.maxTotal}` : ""}${extracted.maxEta ? ` within ${extracted.maxEta} min` : ""}. Try loosening the budget, spice, or ETA filter and I'll search again.`,
      askedClarifyingQuestion: false,
    };
  }

  // Every candidate was filtered to the requested meal, snack, dessert, or drink type.
  let chosenRest = searchData.results[0];
  let chosenDish = chosenRest.safe_dishes[0];
  if (!chosenDish) {
    return {
      reply: `I found **${chosenRest.restaurant.name}**, but no safe dish matched your exact filters.`,
      askedClarifyingQuestion: false,
    };
  }

  // Decide whether to REPLACE the existing cart item or add alongside it:
  // If user didn't explicitly say "also add" / "plus" / "along with", and either:
  //   - they said "instead" / "swap" / "replace" / "change" / "don't like", OR
  //   - they're switching restaurants, OR
  //   - adding on top would exceed their hard request_max_total
  // then cleanly replace the cart item instead of throwing a confusing ₹750 > ₹500 error!
  const wantsKeepExisting = /\b(?:also\s+add|add\s+another|along\s+with|plus|extra)\b/i.test(lower);
  const wantsReplace =
    /\b(?:instead|swap|replace|change|switch|don'?t\s+like|not\s+this|nahi\s+pasand)\b/i.test(lower);
  const switchingRestaurant =
    cartView.items.length > 0 && cartView.restaurant?.id !== chosenRest.restaurant.id;
  const projectedWithExisting = cartView.total + chosenDish.price * desiredQty;
  const effectiveMaxTotal = extracted.maxTotal ?? cartView.request_max_total;
  const wouldExceedBudgetByStacking =
    cartView.items.length > 0 &&
    effectiveMaxTotal !== null &&
    projectedWithExisting > effectiveMaxTotal &&
    chosenDish.price * desiredQty <= effectiveMaxTotal;

  const shouldClearFirst =
    cartView.items.length > 0 &&
    !wantsKeepExisting &&
    (wantsReplace || switchingRestaurant || wouldExceedBudgetByStacking);

  if (shouldClearFirst) {
    await clearCartItemsViaMcp(cartView, call);
  }

  // Add to cart (supports multi-restaurant stacking when user says "also add" / "plus" / "along with")
  const addRes = await call("add_to_cart", {
    dish_id: chosenDish.id,
    quantity: desiredQty,
    mode: wantsKeepExisting ? "add" : "set",
    replace_cart: !wantsKeepExisting && (switchingRestaurant || shouldClearFirst) ? true : undefined,
    allow_multi_restaurant: wantsKeepExisting ? true : undefined,
    max_total: extracted.maxTotal ?? undefined,
    extra_allergens: extracted.extraAllergens.length > 0 ? extracted.extraAllergens : undefined,
  });

  if (addRes.isError) {
    const msg = (addRes.data as { error?: { message?: string } })?.error?.message ?? "Could not add dish.";
    return { reply: `Couldn't add **${chosenDish.name}**: ${msg}`, askedClarifyingQuestion: false };
  }

  // Preview order (never places in the same turn!)
  const prevRes = await call("preview_order", { acknowledge_high_value: false });
  if (prevRes.isError) {
    const msg = (prevRes.data as { error?: { message?: string } })?.error?.message ?? "Preview failed.";
    return {
      reply: `Added ${desiredQty}x **${chosenDish.name}** (${chosenDish.veg_type}) from **${chosenRest.restaurant.name}** (₹${chosenDish.price * desiredQty}). Note: ${msg}`,
      askedClarifyingQuestion: false,
    };
  }

  const preview = prevRes.data as {
    status: string;
    cart: CartView;
    requires_high_value_ack: boolean;
    warnings: string[];
  };

  if (preview.status === "HIGH_VALUE_ACK_REQUIRED") {
    const ingredientNote = formatIngredientAvoidanceNote(chosenDish.name, avoidedIngredients);
    return {
      reply: `I added **${desiredQty}x ${chosenDish.name}** (${chosenDish.veg_type}) from **${chosenRest.restaurant.name}**${ingredientNote ? ` — ${ingredientNote}` : ""}. Total **₹${preview.cart.total}**, which is above **₹2,000**. Please reply **confirm** (or click **Acknowledge High-Value Order**) to proceed with this large order.`,
      askedClarifyingQuestion: true,
    };
  }

  const ingredientNote = formatIngredientAvoidanceNote(chosenDish.name, avoidedIngredients);
  const warnText = preview.warnings.length > 0 ? ` Warning: ${preview.warnings[0]}` : "";
  return {
    reply: `Added **${desiredQty}x ${chosenDish.name}** (${chosenDish.veg_type}) from **${chosenRest.restaurant.name}** (₹${chosenDish.price} each, spice ${chosenDish.spice_level}/5, ETA ~${preview.cart.eta_minutes} min)${ingredientNote ? `; **Ingredient check:** ${ingredientNote}` : ""}. Total **₹${preview.cart.total}**.${warnText} Reply **yes** or click **Confirm Order** to place it.`,
    askedClarifyingQuestion: true,
  };
}

export async function runGenieAgent(params: {
  user: UserRow;
  messages: ChatTurnMessage[];
  onEvent?: (evt: AgentStreamEvent) => void;
}): Promise<AgentRunResult> {
  const { user, messages, onEvent } = params;
  const latestUserMsg = [...messages].reverse().find((m) => m.role === "user");
  const latestText = latestUserMsg?.content ?? "";
  const turnId = `turn_${crypto.randomUUID()}`;

  // Apply hard constraints mentioned in chat IMMEDIATELY before tools run
  // (chat can ADD allergens or set request budget, NEVER remove profile allergens!)
  const extracted = extractConstraintsFromMessage(latestText);
  if (
    extracted.extraAllergens.length > 0 ||
    extracted.maxTotal !== null ||
    extracted.maxEta !== null
  ) {
    await updateCartConstraints(user, {
      extra_allergens: extracted.extraAllergens,
      ...(extracted.maxTotal !== null ? { max_total: extracted.maxTotal } : {}),
      ...(extracted.maxEta !== null ? { max_eta: extracted.maxEta } : {}),
    });
  }

  const { client, close } = await createInProcessMcpClient(user);
  const traces: ToolCallTrace[] = [];
  let pendingConfirmation: PendingConfirmationView | null = null;
  let usage: AgentRunResult["usage"] = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  let askedClarifyingQuestion = false;
  let reply = "";

  const chosen = selectProvider();
  const useLocalSuggestions = chosen.provider !== "local" && isSuggestionTurn(latestText);
  const useLocalMultiDishOrder =
    chosen.provider !== "local" &&
    explicitDishTerms(latestText.toLowerCase()).length > 1 &&
    /\b(?:add(?:\s+to\s+(?:my\s+)?cart)?|order|buy)\b/i.test(latestText);
  const useLocalPlanner = useLocalSuggestions || useLocalMultiDishOrder;
  let usedProvider = chosen.provider;
  let usedModel = chosen.model;

  try {
    if (chosen.provider !== "local" && !useLocalPlanner) {
      try {
        const res = await runOpenAiCompatLoop({
          provider: chosen.provider,
          model: chosen.model,
          user,
          history: messages.slice(-14),
          turnId,
          userConfirmedThisTurn: extracted.isConfirmation,
          client,
          traces,
          onEvent,
          onPendingConfirmation: (p) => {
            pendingConfirmation = p;
          },
        });
        reply = res.reply;
        usage = res.usage;
        askedClarifyingQuestion = /\?\s*$/.test(reply) || pendingConfirmation !== null;
      } catch (err) {
        console.warn(`[agent] ${chosen.provider} failed, falling back to local planner:`, err);
        usedProvider = "local";
        usedModel = "deterministic-planner-v1-fallback";
        const fallback = await runLocalPlanner({
          user,
          history: messages.slice(-14),
          latestText,
          turnId,
          userConfirmedThisTurn: extracted.isConfirmation,
          client,
          traces,
          onEvent,
          onPendingConfirmation: (p) => {
            pendingConfirmation = p;
          },
        });
        reply = fallback.reply;
        askedClarifyingQuestion = fallback.askedClarifyingQuestion;
      }
    } else {
      if (useLocalPlanner) {
        usedProvider = "local";
        usedModel = useLocalMultiDishOrder
          ? "deterministic-multi-dish-order-v1"
          : "deterministic-suggestions-v1";
      }
      const res = await runLocalPlanner({
        user,
        history: messages.slice(-14),
        latestText,
        turnId,
        userConfirmedThisTurn: extracted.isConfirmation,
        client,
        traces,
        onEvent,
        onPendingConfirmation: (p) => {
          pendingConfirmation = p;
        },
      });
      reply = res.reply;
      askedClarifyingQuestion = res.askedClarifyingQuestion;
    }

    const freshCart = await viewCart(user);
    onEvent?.({ type: "cart", payload: freshCart });
    onEvent?.({ type: "delta", payload: { text: reply } });

    const result: AgentRunResult = {
      reply,
      provider: usedProvider,
      model: usedModel,
      toolCalls: traces,
      cart: freshCart,
      pendingConfirmation,
      usage,
      askedClarifyingQuestion,
    };
    onEvent?.({ type: "done", payload: result });
    return result;
  } finally {
    await close();
  }
}

