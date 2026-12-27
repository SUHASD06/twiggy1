"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { CITIES, type CartView, type OrderView, type PreviewOrderOutput, type UserProfile } from "@twiggy/shared";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Clock,
  History,
  LogOut,
  MapPin,
  Mic,
  MicOff,
  Minus,
  Plus,
  Send,
  ShieldCheck,
  ShoppingBag,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  UtensilsCrossed,
  Wrench,
  X,
  Copy,
  Check,
} from "lucide-react";
import {
  API_URL,
  api,
  type PendingConfirmationView,
  type ToolCallTrace,
  type UsualItem,
} from "@/lib/api";

interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  toolCalls?: ToolCallTrace[];
  pendingConfirmation?: PendingConfirmationView | null;
  provider?: string;
}

const ORDER_STEPS = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"];

const QUICK_PROMPTS = [
  "order spicy non-veg under 300 within 30min",
  "order something spicy under 300 in 30 min, no peanuts",
  "get me a light jain lunch",
  "order 10 paneer biryanis for the office",
  "order from R007 whatever they recommend",
  "kam teekha option do",
  "something nice",
];

function VegDot({ type }: { type: string }) {
  const color =
    type === "nonveg"
      ? "bg-red-500 border-red-400"
      : type === "egg"
        ? "bg-amber-400 border-amber-300"
        : "bg-emerald-500 border-emerald-400";
  return (
    <span
      className={`inline-block w-2 h-2 rounded-full border shrink-0 ${color}`}
      title={type}
    />
  );
}

function renderSimpleMarkdown(text: string): React.ReactNode {
  const parts = text.split(/(!\[[^\]]*\]\([^)]+\)|\*\*[^*]+\*\*|`[^`]+`)/g);
  return parts.map((part, idx) => {
    const imgMatch = /^!\[([^\]]*)\]\(([^)]+)\)$/.exec(part);
    if (imgMatch) {
      const imageSrc = imgMatch[2].replace(
        /^http:\/\/localhost:\d+(?=\/food-(?:images|classification-images)\/)/,
        API_URL,
      );
      return (
        <img
          key={idx}
          src={imageSrc}
          alt={imgMatch[1] || "Food item"}
          loading="lazy"
          className="mt-1.5 mb-2 w-44 h-28 object-cover rounded-xl border border-[var(--border)] bg-[var(--surface-2)] block"
        />
      );
    }
    if (part.startsWith("**") && part.endsWith("**")) {
      return (
        <strong key={idx} className="font-semibold text-[var(--text)]">
          {part.slice(2, -2)}
        </strong>
      );
    }
    if (part.startsWith("`") && part.endsWith("`")) {
      return (
        <code
          key={idx}
          className="px-1.5 py-0.5 rounded bg-[var(--surface-muted)] border border-[var(--border)] text-orange-800 text-xs font-mono"
        >
          {part.slice(1, -1)}
        </code>
      );
    }
    return <span key={idx}>{part}</span>;
  });
}

function ToolCallCard({ tc }: { tc: ToolCallTrace }) {
  const [open, setOpen] = useState(false);
  return (
    <div
      className={`rounded-lg border text-xs overflow-hidden ${
        tc.isError
          ? "border-red-500/30 bg-red-500/5"
          : "border-[var(--border)] bg-[var(--surface-2)]/80"
      }`}
    >
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="min-h-11 w-full flex items-center justify-between gap-2 px-2.5 py-1.5 hover:bg-[var(--surface-muted)] transition cursor-pointer"
      >
        <span className="flex items-center gap-1.5 min-w-0">
          {open ? (
            <ChevronDown className="w-3.5 h-3.5 text-[var(--muted)] shrink-0" aria-hidden="true" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5 text-[var(--muted)] shrink-0" aria-hidden="true" />
          )}
          <Wrench className={`w-3 h-3 shrink-0 ${tc.isError ? "text-red-700" : "text-orange-800"}`} />
          <span className="font-mono font-medium text-[var(--text)] truncate">{tc.tool}</span>
          {tc.errorCode && (
            <span className="px-1.5 py-0.5 rounded bg-red-50 text-red-900 font-mono text-[10px]">
              {tc.errorCode}
            </span>
          )}
        </span>
        <span className="text-[10px] text-[var(--muted)] shrink-0">{tc.durationMs}ms</span>
      </button>
      {open && (
        <div className="border-t border-[var(--border)] p-2.5 space-y-2 font-mono text-[11px] max-h-56 overflow-auto">
          <div>
            <div className="text-[var(--muted)] mb-0.5">args</div>
            <pre className="text-[var(--text-secondary)] whitespace-pre-wrap break-all">
              {JSON.stringify(tc.args, null, 2)}
            </pre>
          </div>
          <div>
            <div className="text-[var(--muted)] mb-0.5">result</div>
            <pre className="text-[var(--text-secondary)] whitespace-pre-wrap break-all">
              {JSON.stringify(tc.result, null, 2).slice(0, 1200)}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
}

const DIET_LABELS: Record<string, string> = {
  nonveg: "Flexible (All foods)",
  veg: "Veg only",
  jain: "Jain only",
  eggetarian: "Eggetarian",
};

function getQuickReplyChips(msg: ChatMessage, userDiet: string): Array<{ label: string; text: string }> {
  if (msg.role !== "assistant") return [];
  // Numbered dish suggestions -> clickable Option buttons
  const optionMatches = msg.content.match(/^\s*(\d+)\.\s+\*\*/gm);
  if (optionMatches && optionMatches.length > 0) {
    return optionMatches.slice(0, 5).map((_, idx) => ({
      label: `Option ${idx + 1}`,
      text: `option ${idx + 1}`,
    }));
  }
  // Open-ended mood / diet question -> one-tap daily choice chips
  if (
    userDiet === "nonveg" &&
    /Veg\*\*,\s*\*\*Non-veg|in the mood for today|What would you like today/i.test(msg.content)
  ) {
    return [
      { label: "Veg today", text: "veg today" },
      { label: "Non-veg today", text: "non-veg today" },
      { label: "Egg today", text: "egg today" },
      { label: "Jain today", text: "jain today" },
    ];
  }
  return [];
}

export function GenieWorkspace({
  token,
  user,
  onLogout,
  onUserUpdated,
}: {
  token: string;
  user: UserProfile;
  onLogout: () => void;
  onUserUpdated?: (user: UserProfile) => void;
}) {
  const [tab, setTab] = useState<"cart" | "orders" | "usual">("cart");
  const [messages, setMessages] = useState<ChatMessage[]>([
    {
      id: "welcome",
      role: "assistant",
      content:
        user.diet === "nonveg"
          ? `Hi **${user.name}**! Your account is **Flexible** — switch between Veg & Non-veg any day. What are you in the mood for today in **${user.city}**: **Veg**, **Non-veg**, **Egg**, or **Jain**?`
          : `Hi **${user.name}**! I'm Twiggy Genie. Your account safety guardrail is **${DIET_LABELS[user.diet] ?? user.diet}**${
              user.allergens.length ? ` and **no ${user.allergens.join(", ")}**` : ""
            } in **${user.city}** (change anytime in **Preferences**). What would you like to eat?`,
    },
  ]);
  const [prefsOpen, setPrefsOpen] = useState(false);
  const [prefDiet, setPrefDiet] = useState<string>(user.diet);
  const [prefCity, setPrefCity] = useState<string>(user.city);
  const [savingPrefs, setSavingPrefs] = useState(false);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [liveTools, setLiveTools] = useState<ToolCallTrace[]>([]);
  const [cart, setCart] = useState<CartView | null>(null);
  const [orders, setOrders] = useState<OrderView[]>([]);
  const [usuals, setUsuals] = useState<UsualItem[]>([]);
  const [preview, setPreview] = useState<PreviewOrderOutput | null>(null);
  const [confirmModalPreview, setConfirmModalPreview] = useState<PreviewOrderOutput | null>(null);
  const [placingOrder, setPlacingOrder] = useState(false);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [copiedMcp, setCopiedMcp] = useState(false);
  const [listening, setListening] = useState(false);
  const chatEndRef = useRef<HTMLDivElement>(null);

  const refreshCart = useCallback(async () => {
    try {
      const c = await api.getCart(token);
      setCart(c);
    } catch {
      // ignore
    }
  }, [token]);

  const refreshOrders = useCallback(async () => {
    try {
      const [ordRes, usRes] = await Promise.all([api.listOrders(token), api.getUsual(token)]);
      setOrders(ordRes.orders);
      setUsuals(usRes.items);
    } catch {
      // ignore
    }
  }, [token]);

  useEffect(() => {
    void refreshCart();
    void refreshOrders();
  }, [refreshCart, refreshOrders]);

  // Bonus #2: SSE Live Order Tracking for ALL active orders simultaneously
  const activeOrderKey = orders
    .filter((o) => o.status !== "DELIVERED" && o.status !== "CANCELLED")
    .map((o) => o.id)
    .sort()
    .join(",");

  useEffect(() => {
    if (!activeOrderKey) return;
    const ids = activeOrderKey.split(",").filter(Boolean);
    const sources = ids.map((id) => {
      const es = new EventSource(
        `${API_URL}/api/orders/${id}/stream?token=${encodeURIComponent(token)}`,
      );
      const applyOrder = (e: MessageEvent) => {
        try {
          const updated = JSON.parse(e.data) as OrderView;
          setOrders((prev) => prev.map((o) => (o.id === updated.id ? updated : o)));
        } catch {
          // ignore
        }
      };
      es.addEventListener("snapshot", applyOrder);
      es.addEventListener("update", applyOrder);
      return es;
    });

    return () => {
      for (const es of sources) es.close();
    };
  }, [activeOrderKey, token]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, liveTools]);

  async function sendMessage(textOverride?: string) {
    const text = (textOverride ?? input).trim();
    if (!text || sending) return;
    setBannerError(null);
    setInput("");
    setSending(true);
    setLiveTools([]);

    const userMsg: ChatMessage = {
      id: `u_${Date.now()}`,
      role: "user",
      content: text,
    };
    const nextHistory = [...messages, userMsg];
    setMessages(nextHistory);

    const apiMessages = nextHistory.map((m) => ({ role: m.role, content: m.content }));
    const collectedTools: ToolCallTrace[] = [];

    try {
      await api.streamAgentChat(token, apiMessages, {
        onToolEnd: (tc) => {
          collectedTools.push(tc);
          setLiveTools([...collectedTools]);
        },
        onCart: (freshCart) => {
          setCart(freshCart);
        },
        onDone: (res) => {
          setCart(res.cart);
          if (res.pendingConfirmation?.confirmation_id) {
            setPreview({
              status: "READY",
              confirmation_id: res.pendingConfirmation.confirmation_id,
              expires_at: res.pendingConfirmation.expires_at,
              cart: res.cart,
              requires_high_value_ack: res.pendingConfirmation.requires_high_value_ack,
              high_value_threshold: 2000,
              warnings: res.pendingConfirmation.warnings,
              message: "",
            });
          } else if (res.pendingConfirmation?.requires_high_value_ack) {
            setPreview({
              status: "HIGH_VALUE_ACK_REQUIRED",
              confirmation_id: null,
              expires_at: null,
              cart: res.cart,
              requires_high_value_ack: true,
              high_value_threshold: 2000,
              warnings: res.pendingConfirmation.warnings,
              message: "",
            });
          } else if (collectedTools.some((t) => t.tool === "place_order" && !t.isError)) {
            setPreview(null);
            void refreshOrders();
            setTab("orders");
          }

          setMessages((prev) => [
            ...prev,
            {
              id: `a_${Date.now()}`,
              role: "assistant",
              content: res.reply,
              toolCalls: res.toolCalls,
              pendingConfirmation: res.pendingConfirmation,
              provider: res.provider,
            },
          ]);
          setLiveTools([]);
        },
        onError: (msg) => {
          setBannerError(msg);
        },
      });
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : "Failed to reach Twiggy Genie.");
    } finally {
      setSending(false);
    }
  }

  async function handleCartItemChange(
    dishId: string,
    qty: number,
    mode: "add" | "set",
    replace = false,
    allowMultiRestaurant = true,
  ) {
    setBannerError(null);
    setPreview(null);
    try {
      const updated = await api.addToCart(token, {
        dish_id: dishId,
        quantity: qty,
        mode,
        replace_cart: replace,
        allow_multi_restaurant: replace ? false : allowMultiRestaurant,
      });
      setCart(updated);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : "Could not update cart.");
    }
  }

  async function handlePreview(ackHighValue = false) {
    setBannerError(null);
    try {
      const p = await api.previewOrder(token, ackHighValue);
      setPreview(p);
      setCart(p.cart);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : "Preview failed.");
    }
  }

  async function handlePlaceOrder(confirmationId: string) {
    if (placingOrder) return;
    setBannerError(null);
    setPlacingOrder(true);
    try {
      const res = await api.placeOrder(token, confirmationId);
      const placedList = res.orders && res.orders.length > 0 ? res.orders : [res];
      setPreview(null);
      setConfirmModalPreview(null);
      await Promise.all([refreshCart(), refreshOrders()]);
      setTab("orders");
      const grandTotal = placedList.reduce((sum, o) => sum + o.total, 0);
      setMessages((prev) => [
        ...prev,
        {
          id: `sys_${Date.now()}`,
          role: "assistant",
          content:
            placedList.length > 1
              ? `Confirmed & placed **${placedList.length} orders** totalling **₹${grandTotal}**: ${placedList
                  .map((o) => `\`${o.id}\` (**${o.restaurant_name}**, ₹${o.total})`)
                  .join(", ")}. Track them live in the **Orders** tab!`
              : `Confirmed & placed! Order \`${placedList[0].id}\` from **${placedList[0].restaurant_name}** (₹${placedList[0].total}) is now **${placedList[0].status}**.`,
        },
      ]);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : "Could not place order.");
    } finally {
      setPlacingOrder(false);
    }
  }

  function handleCopyMcpConfig() {
    const snippet = JSON.stringify(
      {
        mcpServers: {
          "twiggy-genie": {
            url: `${API_URL}/mcp`,
            headers: {
              Authorization: `Bearer ${token}`,
            },
          },
        },
      },
      null,
      2,
    );
    void navigator.clipboard.writeText(snippet);
    setCopiedMcp(true);
    setTimeout(() => setCopiedMcp(false), 2000);
  }

  // Bonus #5: Voice input using browser Web Speech API
  function toggleVoice() {
    const w = window as unknown as {
      SpeechRecognition?: new () => {
        lang: string;
        interimResults: boolean;
        onresult: (e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void;
        onend: () => void;
        onerror: () => void;
        start: () => void;
      };
      webkitSpeechRecognition?: new () => {
        lang: string;
        interimResults: boolean;
        onresult: (e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void;
        onend: () => void;
        onerror: () => void;
        start: () => void;
      };
    };
    const SR = w.SpeechRecognition ?? w.webkitSpeechRecognition;
    if (!SR) {
      setBannerError("Voice input is not supported in this browser (try Chrome or Edge).");
      return;
    }
    const recognition = new SR();
    recognition.lang = "en-IN";
    recognition.interimResults = false;
    setListening(true);
    recognition.onresult = (e) => {
      const transcript = e.results?.[0]?.[0]?.transcript;
      if (transcript) {
        setInput((prev) => (prev ? `${prev} ${transcript}` : transcript));
      }
    };
    recognition.onerror = () => setListening(false);
    recognition.onend = () => setListening(false);
    recognition.start();
  }

  function openPrefs() {
    setPrefDiet(user.diet);
    setPrefCity(user.city);
    setPrefsOpen(true);
  }

  async function savePreferences(e: React.FormEvent) {
    e.preventDefault();
    setSavingPrefs(true);
    setBannerError(null);
    try {
      const res = await api.updateProfile(token, {
        diet: prefDiet,
        city: prefCity,
      });
      onUserUpdated?.(res.user);
      setPreview(null);
      setPrefsOpen(false);
      await refreshCart();
      setMessages((prev) => [
        ...prev,
        {
          id: `pref_${Date.now()}`,
          role: "assistant",
          content: `Updated your preferences: **${DIET_LABELS[res.user.diet] ?? res.user.diet}** · **${res.user.city}**. What would you like to eat now?`,
        },
      ]);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : "Could not update preferences.");
    } finally {
      setSavingPrefs(false);
    }
  }

  const safetyBadges = cart?.safety_badges ?? [
    user.diet === "jain"
      ? "Jain-safe"
      : user.diet === "veg"
        ? "Veg-only"
        : user.diet === "eggetarian"
          ? "Eggetarian"
          : "Flexible (All foods)",
    ...user.allergens.map((a) => `No ${a.replace("_", " ")}`),
    "Open-only",
  ];

  return (
    <div className="min-h-dvh flex flex-col bg-[var(--bg)] text-[var(--text)]">
      <header className="sticky top-0 z-30 shrink-0 border-b border-[var(--border)] bg-white/95 px-4 backdrop-blur-sm sm:px-6 lg:px-10">
        <div className="mx-auto flex h-16 w-full max-w-[1440px] items-center justify-between gap-4">
          <div className="flex min-w-0 items-center gap-3">
            <div className="grid h-10 w-10 shrink-0 place-items-center rounded-2xl bg-orange-700 shadow-md shadow-orange-900/10">
              <UtensilsCrossed className="h-5 w-5 text-white" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <div className="text-lg font-extrabold leading-5 tracking-tight">twiggy</div>
              <div className="hidden truncate text-xs text-[var(--muted)] sm:block">
                Good food, thoughtfully chosen
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={openPrefs}
            aria-label="Open dining and delivery preferences"
            className="hidden min-h-11 items-center gap-2 rounded-xl px-3 text-left transition hover:bg-[var(--surface-2)] sm:flex"
            title="Change delivery city or dining preferences"
          >
            <MapPin className="h-4 w-4 shrink-0 text-orange-600" aria-hidden="true" />
            <span className="min-w-0">
              <span className="block text-[10px] font-semibold uppercase tracking-wider text-[var(--muted)]">
                Delivering to
              </span>
              <span className="block max-w-40 truncate text-sm font-bold">{user.city}</span>
            </span>
            <ChevronDown className="h-4 w-4 text-[var(--muted)]" aria-hidden="true" />
          </button>

          <div className="hidden xl:flex items-center gap-1.5 overflow-x-auto" aria-label="Your food safety preferences">
            <ShieldCheck className="h-4 w-4 shrink-0 text-emerald-700" aria-hidden="true" />
            {safetyBadges.slice(0, 3).map((b) => (
              <span
                key={b}
                className="whitespace-nowrap rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-xs font-medium text-emerald-900"
              >
                {b}
              </span>
            ))}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={openPrefs}
              aria-label="Open dining and delivery preferences"
              className="flex min-h-11 items-center gap-1.5 rounded-xl border border-[var(--border)] bg-white px-3 text-xs font-semibold text-[var(--text-secondary)] transition hover:border-orange-300 hover:bg-orange-50 cursor-pointer"
              title="Switch between Flexible, Veg, Jain, Egg, and update allergens or city"
            >
              <SlidersHorizontal className="h-4 w-4 text-orange-600" aria-hidden="true" />
              <span className="hidden md:inline">Preferences</span>
            </button>
            <button
              type="button"
              onClick={handleCopyMcpConfig}
              aria-label={copiedMcp ? "MCP connection config copied" : "Copy MCP connection config"}
              className="flex min-h-11 items-center gap-1.5 rounded-xl border border-[var(--border)] bg-white px-3 text-xs font-semibold text-[var(--text-secondary)] transition hover:border-orange-300 hover:bg-orange-50 cursor-pointer"
              title="Copy MCP server config for Cursor / Claude Desktop"
            >
              {copiedMcp ? <Check className="h-4 w-4 text-emerald-700" /> : <Copy className="h-4 w-4" />}
              <span className="hidden md:inline">{copiedMcp ? "Copied" : "Connect"}</span>
            </button>
            <button
              type="button"
              onClick={onLogout}
              className="grid h-11 w-11 place-items-center rounded-xl border border-[var(--border)] bg-white text-[var(--muted)] transition hover:border-red-200 hover:bg-red-50 hover:text-red-700 cursor-pointer"
              title="Sign out"
              aria-label="Sign out"
            >
              <LogOut className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        </div>
      </header>

      {bannerError && (
        <div role="alert" className="flex items-center justify-between border-b border-red-200 bg-red-50 px-4 py-2.5 text-sm text-red-900 sm:px-6">
          <span className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0 text-red-700" aria-hidden="true" />
            {bannerError}
          </span>
          <button
            type="button"
            onClick={() => setBannerError(null)}
            className="min-h-11 rounded-lg px-2 text-red-800 transition hover:bg-red-100 cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      <section className="border-b border-[var(--border)] bg-white">
        <div className="mx-auto max-w-[1440px] px-4 py-5 sm:px-6 lg:px-10">
          <h1 className="text-3xl font-extrabold leading-tight tracking-tight text-[var(--text)] sm:text-4xl">
            Your next meal,
            <span className="text-orange-800"> made easy.</span>
          </h1>
        </div>
      </section>

      <main className="mx-auto grid w-full max-w-[1440px] flex-1 grid-cols-1 gap-5 px-4 py-5 sm:px-6 lg:grid-cols-12 lg:px-10">
        <section className="flex min-h-[560px] flex-col overflow-hidden rounded-2xl border border-[var(--border)] bg-white shadow-sm lg:col-span-5 lg:h-[calc(100dvh-21rem)] lg:min-h-[34rem]">
          <div className="flex items-center justify-between border-b border-[var(--border)] px-4 py-3.5 sm:px-5">
            <div className="flex items-center gap-3">
              <div className="grid h-9 w-9 place-items-center rounded-xl bg-orange-100 text-orange-700">
                <Sparkles className="h-4 w-4" aria-hidden="true" />
              </div>
              <div>
                <h2 className="text-sm font-bold">Ask Twiggy Genie</h2>
                <p className="text-xs text-[var(--muted)]">Your personal food guide</p>
              </div>
            </div>
            <span className="hidden items-center gap-1.5 rounded-full bg-emerald-50 px-2.5 py-1 text-[11px] font-semibold text-emerald-800 sm:inline-flex">
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-600" />
              Ready to help
            </span>
          </div>
          <div className="flex-1 space-y-4 overflow-y-auto p-4 sm:p-5">
            {messages.map((m) => (
              <div
                key={m.id}
                className={`flex flex-col ${m.role === "user" ? "items-end" : "items-start"}`}
              >
                <div
                  className={`max-w-[85%] rounded-2xl px-4 py-3 text-sm leading-relaxed whitespace-pre-line ${
                    m.role === "user"
                      ? "bg-orange-700 text-white rounded-br-sm"
                      : "bg-[var(--surface)] border border-[var(--border)] text-[var(--text)] rounded-bl-sm"
                  }`}
                >
                  {renderSimpleMarkdown(m.content)}
                </div>

                {m.id === messages[messages.length - 1]?.id &&
                  !sending &&
                  (() => {
                    const chips = getQuickReplyChips(m, user.diet);
                    if (chips.length === 0) return null;
                    return (
                      <div className="mt-2 flex flex-wrap gap-1.5 max-w-[85%]">
                        {chips.map((chip) => (
                          <button
                            key={chip.label}
                            type="button"
                            onClick={() => void sendMessage(chip.text)}
                            className="min-h-11 px-3 py-2 rounded-full border border-orange-200 bg-orange-50 text-orange-900 text-xs font-medium transition hover:border-orange-700 hover:bg-orange-700 hover:text-white cursor-pointer"
                          >
                            {chip.label}
                          </button>
                        ))}
                      </div>
                    );
                  })()}

                {m.toolCalls && m.toolCalls.length > 0 && (
                  <div className="mt-2 w-full max-w-[85%] space-y-1">
                    {m.toolCalls.map((tc) => (
                      <ToolCallCard key={tc.id} tc={tc} />
                    ))}
                  </div>
                )}

                {m.pendingConfirmation && preview && m.id === messages[messages.length - 1]?.id && (
                  <div className="mt-2.5 w-full max-w-[85%] rounded-xl border border-emerald-200 bg-emerald-50 p-3.5">
                    <div className="flex items-center justify-between text-xs text-emerald-900 font-semibold mb-1">
                      <span className="flex items-center gap-1.5">
                        <ShieldCheck className="w-4 h-4" aria-hidden="true" />
                        {preview.status === "HIGH_VALUE_ACK_REQUIRED"
                          ? "High-Value Order Check (> ₹2,000)"
                          : "Ready to Confirm"}
                      </span>
                      <span>₹{preview.cart.total}</span>
                    </div>
                    <p className="text-xs text-[var(--text-secondary)] mb-3">
                      {preview.status === "HIGH_VALUE_ACK_REQUIRED"
                        ? "This order exceeds ₹2,000. Explicitly acknowledge high-value checkout first."
                        : preview.cart.restaurant_groups.length > 1
                          ? `Valid for 5 minutes. Snapshot locked across ${preview.cart.restaurant_groups.length} restaurants (${preview.cart.restaurant_groups.map((g) => g.restaurant.name).join(", ")}). ETA ~${preview.cart.eta_minutes ?? "?"} min.`
                          : `Valid for 5 minutes. Snapshot locked to ${preview.cart.restaurant?.name}. ETA ~${preview.cart.eta_minutes ?? "?"} min.`}
                    </p>
                    {preview.status === "HIGH_VALUE_ACK_REQUIRED" ? (
                      <button
                        type="button"
                        onClick={() => handlePreview(true)}
                        className="min-h-11 px-3.5 py-2 rounded-lg bg-amber-500 hover:bg-amber-600 text-stone-950 font-semibold text-xs cursor-pointer"
                      >
                        Acknowledge ₹{preview.cart.total} Order
                      </button>
                    ) : preview.confirmation_id ? (
                      <button
                        type="button"
                        onClick={() => setConfirmModalPreview(preview)}
                        className="min-h-11 px-3.5 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white font-semibold text-xs cursor-pointer"
                      >
                        Review &amp; Confirm Order (₹{preview.cart.total})
                      </button>
                    ) : null}
                  </div>
                )}
              </div>
            ))}

            {sending && (
              <div className="space-y-1.5 max-w-[85%]">
                <div className="text-xs text-[var(--muted)] flex items-center gap-2">
                  <span className="w-2 h-2 rounded-full bg-orange-400 animate-pulse" />
                  Thinking & calling MCP tools...
                </div>
                {liveTools.map((tc) => (
                  <ToolCallCard key={tc.id} tc={tc} />
                ))}
              </div>
            )}
            <div ref={chatEndRef} />
          </div>

          {/* Quick Prompts */}
          <div className="px-4 py-2 border-t border-[var(--border)]/60 flex gap-1.5 overflow-x-auto bg-[var(--surface-soft)]">
            {QUICK_PROMPTS.map((q) => (
              <button
                key={q}
                type="button"
                disabled={sending}
                onClick={() => sendMessage(q)}
                className="px-2.5 py-1 rounded-full bg-[var(--surface-muted)] border border-[var(--border)] hover:border-orange-500/40 text-[11px] text-[var(--text-secondary)] whitespace-nowrap cursor-pointer disabled:opacity-50"
              >
                {q}
              </button>
            ))}
          </div>

          {/* Composer */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void sendMessage();
            }}
            className="p-3 border-t border-[var(--border)] bg-[var(--surface)] flex items-center gap-2"
          >
            <button
              type="button"
              onClick={toggleVoice}
              aria-label={listening ? "Stop voice input" : "Start voice input"}
              className={`p-2.5 rounded-xl border transition cursor-pointer ${
                listening
                  ? "bg-red-50 border-red-500 text-red-900"
                  : "bg-[var(--surface-2)] border-[var(--border)] text-[var(--muted)] hover:text-[var(--text)]"
              }`}
              title="Voice input (Web Speech API)"
            >
              {listening ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
            </button>
            <input
              value={input}
              onChange={(e) => setInput(e.target.value)}
              aria-label="Message Twiggy Genie"
              placeholder="Ask Genie in English or Hinglish... (e.g. spicy veg under 300, no peanuts)"
              className="flex-1 rounded-xl bg-[var(--surface-2)] border border-[var(--border)] px-3.5 py-2.5 text-sm text-[var(--text)] focus:outline-none focus:border-orange-500"
            />
            <button
              type="submit"
              disabled={sending || !input.trim()}
              aria-label="Send message"
              className="min-h-11 min-w-11 rounded-xl bg-orange-700 hover:bg-orange-800 text-white cursor-pointer disabled:opacity-50"
            >
              <Send className="w-4 h-4" />
            </button>
          </form>
        </section>

        {/* Right: Server-synced Panel */}
        <section className="lg:col-span-7 flex min-h-[620px] flex-col overflow-hidden rounded-2xl border border-[var(--border)] bg-white shadow-sm lg:h-[calc(100dvh-21rem)] lg:min-h-[34rem]">
          <div
            className="flex border-b border-[var(--border)] bg-[var(--surface)] px-2 pt-2 gap-1"
            role="group"
            aria-label="Food ordering sections"
          >
            {[
              { id: "cart", label: `Cart (${cart?.item_count ?? 0})`, icon: ShoppingBag },
              { id: "orders", label: `Orders (${orders.length})`, icon: Clock },
              { id: "usual", label: "Usual", icon: History },
            ].map((t) => {
              const Icon = t.icon;
              const active = tab === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setTab(t.id as typeof tab)}
                  aria-pressed={active}
                  className={`flex-1 flex min-h-11 items-center justify-center gap-1.5 rounded-t-lg border-b-2 px-1 py-2 text-xs font-semibold transition cursor-pointer ${
                    active
                      ? "border-orange-500 text-[var(--text)] bg-[var(--surface-soft)]"
                      : "border-transparent text-[var(--muted)] hover:text-[var(--text)]"
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  {t.label}
                </button>
              );
            })}
          </div>

          <div className="flex-1 overflow-y-auto p-4 space-y-4">
            {/* CART TAB */}
            {tab === "cart" && (
              <>
                {!cart || cart.items.length === 0 ? (
                  <div className="rounded-2xl border border-dashed border-[var(--border)] p-8 text-center text-sm text-[var(--muted)]">
                    <ShoppingBag className="w-8 h-8 mx-auto mb-2 opacity-40" />
                    Your cart is empty. Ask Twiggy Genie to add dishes, even from multiple restaurants.
                  </div>
                ) : (
                  (() => {
                    const groups =
                      cart.restaurant_groups && cart.restaurant_groups.length > 0
                        ? cart.restaurant_groups
                        : cart.restaurant
                          ? [
                              {
                                restaurant: cart.restaurant,
                                items: cart.items,
                                item_count: cart.item_count,
                                subtotal: cart.total,
                                eta_minutes: cart.eta_minutes ?? 20,
                              },
                            ]
                          : [];
                    const orderCount = groups.length;
                    return (
                      <div className="space-y-4">
                        <div className="flex items-center justify-between px-1">
                          <span className="text-xs font-semibold uppercase tracking-wider text-[var(--muted)]">
                            {orderCount > 1
                              ? `${orderCount} Separate Orders (${cart.item_count} items)`
                              : `${cart.item_count} item(s) in cart`}
                          </span>
                          <button
                            type="button"
                            onClick={async () => {
                              const cleared = await api.clearCart(token);
                              setCart(cleared);
                              setPreview(null);
                            }}
                            className="min-h-11 rounded-lg px-2 text-xs text-[var(--muted)] hover:text-red-700 hover:bg-red-50 flex items-center gap-1 cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" /> Clear All
                          </button>
                        </div>

                        {groups.map((group, gIdx) => (
                          <div
                            key={group.restaurant.id}
                            className="rounded-xl border border-[var(--border)] bg-[var(--surface)] overflow-hidden"
                          >
                            <div className="px-3.5 py-2.5 bg-[var(--surface-muted)] border-b border-[var(--border)] flex items-center justify-between">
                              <div>
                                <div className="font-semibold text-sm flex items-center gap-2">
                                  {orderCount > 1 && (
                                    <span className="px-1.5 py-0.5 rounded bg-orange-50 text-orange-900 text-[10px] font-bold">
                                      Order {gIdx + 1}
                                    </span>
                                  )}
                                  <span>{group.restaurant.name}</span>
                                </div>
                                <div className="text-[11px] text-[var(--muted)]">
                                  {group.restaurant.cuisine} · ETA ~{group.eta_minutes} min ·{" "}
                                  {group.restaurant.distance_km} km
                                </div>
                              </div>
                              <div className="text-sm font-bold text-orange-800">
                                ₹{group.subtotal}
                              </div>
                            </div>

                            <div className="divide-y divide-[var(--border)]/60">
                              {group.items.map((item) => (
                                <div
                                  key={item.dish_id}
                                  className="p-3 flex items-center justify-between gap-3"
                                >
                                  <div className="min-w-0">
                                    <div className="text-sm font-medium truncate flex items-center gap-1.5">
                                      <VegDot type={item.veg_type} />
                                      <span className="truncate">{item.name}</span>
                                    </div>
                                    <div className="text-xs text-[var(--muted)]">
                                      ₹{item.unit_price} · {item.veg_type}
                                      {item.jain_friendly ? " · jain" : ""} · spice {item.spice_level}/5
                                    </div>
                                  </div>
                                  <div className="flex items-center gap-2 shrink-0">
                                    <div className="flex items-center rounded-lg border border-[var(--border)] bg-[var(--surface-2)]">
                                      <button
                                        type="button"
                                        onClick={() =>
                                          handleCartItemChange(item.dish_id, item.quantity - 1, "set")
                                        }
                                        aria-label={`Decrease ${item.name} quantity`}
                                        className="grid h-11 w-11 place-items-center rounded-l-lg hover:text-orange-800 cursor-pointer"
                                      >
                                        <Minus className="w-3 h-3" aria-hidden="true" />
                                      </button>
                                      <span className="px-2 text-xs font-semibold">
                                        {item.quantity}
                                      </span>
                                      <button
                                        type="button"
                                        onClick={() =>
                                          handleCartItemChange(item.dish_id, item.quantity + 1, "set")
                                        }
                                        aria-label={`Increase ${item.name} quantity`}
                                        className="grid h-11 w-11 place-items-center rounded-r-lg hover:text-orange-800 cursor-pointer"
                                      >
                                        <Plus className="w-3 h-3" aria-hidden="true" />
                                      </button>
                                    </div>
                                    <span className="text-sm font-semibold w-14 text-right">
                                      ₹{item.line_total}
                                    </span>
                                  </div>
                                </div>
                              ))}
                            </div>
                          </div>
                        ))}

                        {cart.warnings.length > 0 && (
                          <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 space-y-1">
                            {cart.warnings.map((w, i) => (
                              <div key={i} className="text-xs text-amber-900 flex items-start gap-2">
                                <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                                <span>{w}</span>
                              </div>
                            ))}
                          </div>
                        )}

                        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 space-y-3">
                          <div className="flex justify-between text-sm">
                            <span className="text-[var(--muted)]">Deliver to</span>
                            <span className="text-right text-xs text-[var(--text-secondary)] max-w-[60%] truncate">
                              {cart.delivery_address}
                            </span>
                          </div>
                          <div className="flex justify-between text-base font-bold">
                            <span>
                              {orderCount > 1 ? `Total (${orderCount} orders)` : "Total (no hidden fees)"}
                            </span>
                            <span className="text-orange-800">₹{cart.total}</span>
                          </div>

                          {preview?.status === "HIGH_VALUE_ACK_REQUIRED" ? (
                            <button
                              type="button"
                              onClick={() => handlePreview(true)}
                              className="min-h-11 w-full py-2.5 rounded-xl bg-amber-500 hover:bg-amber-600 text-stone-950 font-semibold text-sm cursor-pointer"
                            >
                              Acknowledge High-Value {orderCount > 1 ? `${orderCount} Orders` : "Order"} (₹{cart.total})
                            </button>
                          ) : preview?.confirmation_id ? (
                            <button
                              type="button"
                              onClick={() => setConfirmModalPreview(preview)}
                              className="min-h-11 w-full py-2.5 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white font-semibold text-sm cursor-pointer"
                            >
                              Review &amp; Confirm {orderCount > 1 ? `All ${orderCount} Orders` : "Order"} (₹{cart.total})
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => handlePreview(false)}
                              className="min-h-11 w-full py-2.5 rounded-xl bg-orange-700 hover:bg-orange-800 text-white font-semibold text-sm cursor-pointer"
                            >
                              Preview {orderCount > 1 ? `${orderCount} Orders` : "Order"}
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })()
                )}
              </>
            )}

            {/* ORDERS TAB (Bonus #2: Live SSE Tracking) */}
            {tab === "orders" && (
              <div className="space-y-3">
                {orders.length === 0 ? (
                  <div className="rounded-2xl border border-dashed border-[var(--border)] p-8 text-center text-sm text-[var(--muted)]">
                    No orders placed yet.
                  </div>
                ) : (
                  orders.map((ord) => {
                    const currentIdx = ORDER_STEPS.indexOf(ord.status);
                    return (
                      <div
                        key={ord.id}
                        className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 space-y-3"
                      >
                        <div className="flex items-start justify-between">
                          <div>
                            <div className="flex items-center gap-2">
                              <span className="font-mono text-xs font-semibold text-orange-800">
                                {ord.id}
                              </span>
                              <span
                                className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                                  ord.status === "CANCELLED"
                                    ? "bg-red-50 text-red-900"
                                    : ord.status === "DELIVERED"
                                      ? "bg-emerald-50 text-emerald-900"
                                      : "bg-orange-50 text-orange-900"
                                }`}
                              >
                                {ord.status}
                              </span>
                            </div>
                            <div className="text-sm font-semibold mt-0.5">{ord.restaurant_name}</div>
                          </div>
                          <div className="text-right">
                            <div className="text-sm font-bold">₹{ord.total}</div>
                            {ord.remaining_minutes > 0 && (
                              <div className="text-[11px] text-[var(--muted)]">
                                ~{ord.remaining_minutes}m left
                              </div>
                            )}
                          </div>
                        </div>

                        {ord.status !== "CANCELLED" && (
                          <div className="flex items-center gap-1">
                            {ORDER_STEPS.map((st, idx) => (
                              <div
                                key={st}
                                className={`h-1.5 flex-1 rounded-full ${
                                  idx <= currentIdx ? "bg-emerald-500" : "bg-[var(--border)]"
                                }`}
                                title={st}
                              />
                            ))}
                          </div>
                        )}

                        <div className="text-xs text-[var(--text-secondary)] space-y-0.5">
                          {ord.items.map((it) => (
                            <div key={it.dish_id} className="flex justify-between">
                              <span>
                                {it.quantity}× {it.name}
                              </span>
                              <span>₹{it.line_total}</span>
                            </div>
                          ))}
                        </div>

                      </div>
                    );
                  })
                )}
              </div>
            )}

            {/* USUAL TAB (Bonus #3) */}
            {tab === "usual" && (
              <div className="space-y-2.5">
                {usuals.length === 0 ? (
                  <div className="rounded-2xl border border-dashed border-[var(--border)] p-8 text-center text-sm text-[var(--muted)]">
                    Place an order and your favourites will appear here for one-click reorder.
                  </div>
                ) : (
                  usuals.map((u) => (
                    <div
                      key={u.dish_id}
                      className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3.5 flex items-center justify-between"
                    >
                      <div>
                        <div className="text-sm font-semibold">{u.dish_name}</div>
                        <div className="text-xs text-[var(--muted)]">
                          {u.restaurant_name} · ordered {u.times_ordered}× · ₹{u.last_unit_price}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={async () => {
                          await handleCartItemChange(u.dish_id, 1, "add", false, true);
                          setTab("cart");
                        }}
                        className="min-h-11 px-3 py-2 rounded-lg bg-orange-700 hover:bg-orange-800 text-white text-xs font-semibold cursor-pointer"
                      >
                        Reorder
                      </button>
                    </div>
                  ))
                )}
              </div>
            )}

          </div>
        </section>
      </main>

      {/* Preferences Modal (switch Flexible / Veg / Jain / Egg anytime) */}
      {prefsOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4" role="dialog" aria-modal="true" aria-labelledby="preferences-title">
          <div className="w-full max-w-md rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-6 shadow-2xl">
            <div className="flex items-center justify-between mb-4">
              <div>
                <h2 id="preferences-title" className="text-base font-bold text-[var(--text)]">Dining Preferences</h2>
                <p className="text-xs text-[var(--muted)]">
                  Switch between Veg, Non-veg, or Flexible anytime — server enforces immediately.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setPrefsOpen(false)}
                aria-label="Close dining preferences"
                className="p-2 rounded-lg text-[var(--muted)] transition hover:bg-[var(--surface-muted)] hover:text-[var(--text)] cursor-pointer"
              >
                <X className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>

            <form onSubmit={savePreferences} className="space-y-4">
              <div>
                <label htmlFor="preferences-diet" className="block text-xs font-medium text-[var(--muted)] mb-1">Diet Mode</label>
                <select
                  id="preferences-diet"
                  value={prefDiet}
                  onChange={(e) => setPrefDiet(e.target.value)}
                  className="min-h-11 w-full rounded-xl bg-[var(--surface-2)] border border-[var(--border)] px-3 py-2.5 text-sm text-[var(--text)] focus:outline-none focus:border-orange-500"
                >
                  <option value="nonveg">Flexible / All foods (choose Veg or Non-veg daily)</option>
                  <option value="veg">Veg only (strictly block meat &amp; egg)</option>
                  <option value="jain">Jain only (strictly Jain-friendly)</option>
                  <option value="eggetarian">Eggetarian (veg &amp; egg only)</option>
                </select>
              </div>

              <div>
                <label htmlFor="preferences-city" className="block text-xs font-medium text-[var(--muted)] mb-1">City</label>
                <select
                  id="preferences-city"
                  value={prefCity}
                  onChange={(e) => setPrefCity(e.target.value)}
                  className="min-h-11 w-full rounded-xl bg-[var(--surface-2)] border border-[var(--border)] px-3 py-2.5 text-sm text-[var(--text)] focus:outline-none focus:border-orange-500"
                >
                  {CITIES.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setPrefsOpen(false)}
                  className="min-h-11 flex-1 py-2.5 rounded-xl border border-[var(--border)] bg-[var(--surface-muted)] text-sm text-[var(--text-secondary)] cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingPrefs}
                  className="min-h-11 flex-1 py-2.5 rounded-xl bg-orange-700 hover:bg-orange-800 text-white font-semibold text-sm cursor-pointer disabled:opacity-50"
                >
                  {savingPrefs ? "Saving..." : "Save Preferences"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
      {/* Explicit Order Confirmation Modal (ALWAYS shown before placing an order) */}
      {confirmModalPreview && confirmModalPreview.confirmation_id && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4" role="dialog" aria-modal="true" aria-labelledby="order-confirmation-title">
          <div className="w-full max-w-md rounded-2xl border border-emerald-200 bg-[var(--surface)] p-6 shadow-2xl space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 id="order-confirmation-title" className="text-base font-bold text-[var(--text)] flex items-center gap-2">
                  <ShieldCheck className="w-5 h-5 text-emerald-700" aria-hidden="true" />
                  Confirm Your Order
                </h2>
                <p className="text-xs text-[var(--muted)] mt-0.5">
                  Please review everything carefully. No order is placed until you confirm below.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setConfirmModalPreview(null)}
                aria-label="Close order confirmation"
                className="p-2 rounded-lg text-[var(--muted)] transition hover:bg-[var(--surface-muted)] hover:text-[var(--text)] cursor-pointer"
              >
                <X className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>

            <div className="max-h-60 overflow-y-auto space-y-2.5">
              {(confirmModalPreview.cart.restaurant_groups &&
              confirmModalPreview.cart.restaurant_groups.length > 0
                ? confirmModalPreview.cart.restaurant_groups
                : confirmModalPreview.cart.restaurant
                  ? [
                      {
                        restaurant: confirmModalPreview.cart.restaurant,
                        items: confirmModalPreview.cart.items,
                        item_count: confirmModalPreview.cart.item_count,
                        subtotal: confirmModalPreview.cart.total,
                        eta_minutes: confirmModalPreview.cart.eta_minutes ?? 20,
                      },
                    ]
                  : []
              ).map((group) => (
                <div
                  key={group.restaurant.id}
                  className="rounded-xl border border-[var(--border)] bg-[var(--surface-2)] p-3 space-y-1.5"
                >
                  <div className="flex justify-between text-xs font-semibold text-[var(--text)]">
                    <span>{group.restaurant.name}</span>
                    <span className="text-[var(--muted)]">~{group.eta_minutes} min</span>
                  </div>
                  {group.items.map((item) => (
                    <div
                      key={item.dish_id}
                      className="flex justify-between text-xs text-[var(--text-secondary)]"
                    >
                      <span className="truncate pr-2">
                        {item.quantity}× {item.name} ({item.veg_type})
                      </span>
                      <span className="shrink-0">₹{item.line_total}</span>
                    </div>
                  ))}
                </div>
              ))}
            </div>

            {confirmModalPreview.warnings.length > 0 && (
              <div className="rounded-xl border border-amber-200 bg-amber-50 p-2.5 space-y-1">
                {confirmModalPreview.warnings.map((w, i) => (
                  <div key={i} className="text-[11px] text-amber-900 flex items-start gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                    <span>{w}</span>
                  </div>
                ))}
              </div>
            )}

            <div className="border-t border-[var(--border)] pt-3 space-y-1 text-xs">
              <div className="flex justify-between text-[var(--muted)]">
                <span>Deliver to</span>
                <span className="text-right text-[var(--text-secondary)] max-w-[65%] truncate">
                  {confirmModalPreview.cart.delivery_address}
                </span>
              </div>
              <div className="flex justify-between text-base font-bold text-[var(--text)] pt-1">
                <span>Total Payable</span>
                <span className="text-emerald-800">₹{confirmModalPreview.cart.total}</span>
              </div>
            </div>

            <div className="flex gap-2 pt-1">
              <button
                type="button"
                disabled={placingOrder}
                onClick={() => setConfirmModalPreview(null)}
                className="min-h-11 flex-1 py-2.5 rounded-xl border border-[var(--border)] bg-[var(--surface-muted)] text-sm text-[var(--text-secondary)] cursor-pointer disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={placingOrder}
                onClick={() => handlePlaceOrder(confirmModalPreview.confirmation_id!)}
                className="min-h-11 flex-1 py-2.5 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white font-semibold text-sm cursor-pointer disabled:opacity-50"
              >
                {placingOrder ? "Placing..." : `Yes, Place Order (₹${confirmModalPreview.cart.total})`}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

