import type { CartView, OrderView, PreviewOrderOutput, UserProfile } from "@twiggy/shared";

export const API_URL =
  process.env.NEXT_PUBLIC_API_URL?.replace(/\/$/, "") || "http://localhost:4000";

export interface AuthResponse {
  token: string;
  expiresAt: string;
  user: UserProfile;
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

export interface AgentChatResult {
  reply: string;
  provider: string;
  model: string;
  toolCalls: ToolCallTrace[];
  cart: CartView;
  pendingConfirmation: PendingConfirmationView | null;
  usage: { promptTokens: number; completionTokens: number; totalTokens: number };
}

export interface SearchRestaurantResult {
  restaurant: {
    id: string;
    name: string;
    city: string;
    cuisine: string;
    rating: number;
    open_hours: string;
    is_open: boolean;
    distance_km: number;
    eta_minutes: number;
  };
  safe_dishes: Array<{
    id: string;
    name: string;
    veg_type: string;
    jain_friendly: boolean;
    spice_level: number;
    allergens: string[];
    price: number;
    prep_minutes: number;
    rating: number;
  }>;
  matching_dish_count: number;
  hidden_dish_count: number;
}

export interface UsualItem {
  restaurant_id: string;
  restaurant_name: string;
  dish_id: string;
  dish_name: string;
  times_ordered: number;
  last_unit_price: number;
  veg_type: string;
}

export class ApiError extends Error {
  public readonly code: string;
  public readonly status: number;

  constructor(code: string, message: string, status: number) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

async function apiFetch<T>(
  path: string,
  options: RequestInit = {},
  token?: string | null,
): Promise<T> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(options.headers as Record<string, string>),
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, {
      ...options,
      headers,
    });
  } catch (err) {
    const offline =
      err instanceof TypeError || (err instanceof Error && /failed to fetch|network/i.test(err.message));
    if (offline) {
      throw new ApiError(
        "API_UNREACHABLE",
        `Cannot reach the API server at ${API_URL}. Start it with "npm run dev:server", then try again.`,
        0,
      );
    }
    throw err;
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = body?.error;
    throw new ApiError(
      err?.code ?? "REQUEST_FAILED",
      err?.message ?? `Request failed (${res.status})`,
      res.status,
    );
  }
  return body as T;
}

export const api = {
  health: () =>
    apiFetch<{ ok: boolean; ai_provider: string; db_driver: string; enforce_open_hours: boolean }>(
      "/health",
    ),
  signup: (payload: {
    email: string;
    password: string;
    name: string;
    diet: string;
    allergens: string[];
    budget: number;
    city: string;
  }) => apiFetch<AuthResponse>("/api/auth/signup", { method: "POST", body: JSON.stringify(payload) }),
  login: (email: string, password: string) =>
    apiFetch<AuthResponse>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email, password }),
    }),
  createEvalToken: (payload: {
    label: string;
    diet: string;
    allergens: string[];
    city: string;
    budget: number;
  }) =>
    apiFetch<AuthResponse>("/api/auth/eval-token", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  me: (token: string) => apiFetch<{ user: UserProfile }>("/api/auth/me", {}, token),
  updateProfile: (
    token: string,
    patch: { name?: string; diet?: string; allergens?: string[]; budget?: number; city?: string },
  ) =>
    apiFetch<{ user: UserProfile }>(
      "/api/auth/me",
      { method: "PATCH", body: JSON.stringify(patch) },
      token,
    ),
  getCart: (token: string) => apiFetch<CartView>("/api/cart", {}, token),
  addToCart: (
    token: string,
    payload: {
      dish_id: string;
      quantity: number;
      mode: "add" | "set";
      replace_cart?: boolean;
      allow_multi_restaurant?: boolean;
    },
  ) =>
    apiFetch<CartView>(
      "/api/cart/items",
      { method: "POST", body: JSON.stringify(payload) },
      token,
    ),
  clearCart: (token: string) => apiFetch<CartView>("/api/cart", { method: "DELETE" }, token),
  previewOrder: (token: string, acknowledgeHighValue = false) =>
    apiFetch<PreviewOrderOutput>(
      "/api/orders/preview",
      {
        method: "POST",
        body: JSON.stringify({ acknowledge_high_value: acknowledgeHighValue }),
      },
      token,
    ),
  placeOrder: (token: string, confirmationId: string) =>
    apiFetch<OrderView & { orders?: OrderView[] }>(
      "/api/orders",
      { method: "POST", body: JSON.stringify({ confirmation_id: confirmationId }) },
      token,
    ),
  listOrders: (token: string) => apiFetch<{ orders: OrderView[] }>("/api/orders", {}, token),
  getUsual: (token: string) => apiFetch<{ items: UsualItem[] }>("/api/orders/usual", {}, token),
  cancelOrder: (token: string, orderId: string) =>
    apiFetch<OrderView>(`/api/orders/${orderId}/cancel`, { method: "POST" }, token),
  advanceOrder: (token: string, orderId: string) =>
    apiFetch<OrderView>(`/api/orders/${orderId}/advance`, { method: "POST" }, token),
  searchRestaurants: (token: string, query?: string, cuisine?: string) => {
    const params = new URLSearchParams({ limit: "12" });
    if (query) params.set("query", query);
    if (cuisine) params.set("cuisine", cuisine);
    return apiFetch<{ results: SearchRestaurantResult[]; total_found: number }>(
      `/api/restaurants?${params.toString()}`,
      {},
      token,
    );
  },
  getMenu: (token: string, restaurantId: string) =>
    apiFetch<{
      restaurant: SearchRestaurantResult["restaurant"];
      dishes: SearchRestaurantResult["safe_dishes"];
      hidden_dish_count: number;
      total_dish_count: number;
      is_orderable: boolean;
      closed_reason: string | null;
    }>(`/api/restaurants/${restaurantId}/menu`, {}, token),

  async streamAgentChat(
    token: string,
    messages: Array<{ role: "user" | "assistant"; content: string }>,
    handlers: {
      onToolStart?: (tc: { id: string; tool: string; args: Record<string, unknown> }) => void;
      onToolEnd?: (tc: ToolCallTrace) => void;
      onCart?: (cart: CartView) => void;
      onDone?: (result: AgentChatResult) => void;
      onError?: (message: string) => void;
    },
  ): Promise<void> {
    let res: Response;
    try {
      res = await fetch(`${API_URL}/api/agent/chat?stream=true`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/x-ndjson",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ messages }),
      });
    } catch (err) {
      const offline =
        err instanceof TypeError || (err instanceof Error && /failed to fetch|network/i.test(err.message));
      if (offline) {
        throw new Error(
          `Cannot reach the API server at ${API_URL}. Start it with "npm run dev:server", then try again.`,
        );
      }
      throw err;
    }

    if (!res.ok || !res.body) {
      const errBody = await res.json().catch(() => ({}));
      throw new Error(errBody?.error?.message ?? `Agent request failed (${res.status})`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const evt = JSON.parse(trimmed) as { type: string; payload: unknown };
        if (evt.type === "tool_start") handlers.onToolStart?.(evt.payload as never);
        else if (evt.type === "tool_end") handlers.onToolEnd?.(evt.payload as ToolCallTrace);
        else if (evt.type === "cart") handlers.onCart?.(evt.payload as CartView);
        else if (evt.type === "done") handlers.onDone?.(evt.payload as AgentChatResult);
        else if (evt.type === "error") {
          handlers.onError?.((evt.payload as { message?: string })?.message ?? "Agent error");
        }
      }
    }
  },
};

