import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { and, eq, inArray } from "drizzle-orm";
import type { OrderStatus } from "@twiggy/shared";
import { getDb, schema } from "../db/index.js";
import { env } from "../env.js";

const NEXT_STATUS: Partial<Record<OrderStatus, { next: OrderStatus; note: string }>> = {
  PLACED: { next: "ACCEPTED", note: "Restaurant accepted your order." },
  ACCEPTED: { next: "PREPARING", note: "Kitchen started preparing your dishes." },
  PREPARING: { next: "OUT_FOR_DELIVERY", note: "Rider picked up your order and is on the way." },
  OUT_FOR_DELIVERY: { next: "DELIVERED", note: "Order delivered. Enjoy your meal!" },
};

const ACTIVE_STATUSES: OrderStatus[] = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY"];

export const orderEventBus = new EventEmitter();
orderEventBus.setMaxListeners(200);

let timer: NodeJS.Timeout | null = null;
let ticking = false;

export async function advanceOrderStatus(orderId: string): Promise<OrderStatus | null> {
  const db = getDb();
  const [order] = await db.select().from(schema.orders).where(eq(schema.orders.id, orderId));
  if (!order) return null;
  const step = NEXT_STATUS[order.status as OrderStatus];
  if (!step) return null;

  const now = new Date();
  const updated = await db
    .update(schema.orders)
    .set({ status: step.next, statusUpdatedAt: now })
    .where(and(eq(schema.orders.id, orderId), eq(schema.orders.status, order.status)))
    .returning({ id: schema.orders.id, userId: schema.orders.userId });

  if (updated.length === 0) return null;

  await db.insert(schema.orderEvents).values({
    id: `evt_${crypto.randomUUID()}`,
    orderId,
    status: step.next,
    note: step.note,
    time: now,
  });

  orderEventBus.emit(`order:${orderId}`, {
    order_id: orderId,
    user_id: updated[0].userId,
    status: step.next,
    note: step.note,
    time: now.toISOString(),
  });
  orderEventBus.emit(`user:${updated[0].userId}`, {
    order_id: orderId,
    status: step.next,
    note: step.note,
    time: now.toISOString(),
  });

  return step.next;
}

export async function tickOrderSimulator(stepMs: number = env.SIMULATOR_STEP_MS): Promise<number> {
  if (ticking) return 0;
  ticking = true;
  let advancedCount = 0;
  try {
    const db = getDb();
    const activeOrders = await db
      .select()
      .from(schema.orders)
      .where(inArray(schema.orders.status, ACTIVE_STATUSES));

    const nowMs = Date.now();
    for (const order of activeOrders) {
      const elapsed = nowMs - order.statusUpdatedAt.getTime();
      if (elapsed >= stepMs) {
        const res = await advanceOrderStatus(order.id);
        if (res) advancedCount += 1;
      }
    }
  } finally {
    ticking = false;
  }
  return advancedCount;
}

export function startOrderSimulator(): void {
  if (!env.SIMULATOR_ENABLED || timer) return;
  timer = setInterval(() => {
    tickOrderSimulator().catch((err) => {
      console.error("[simulator] tick error:", err);
    });
  }, env.SIMULATOR_TICK_MS);
  if (timer.unref) timer.unref();
}

export function stopOrderSimulator(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

export function emitOrderUpdate(event: {
  order_id: string;
  user_id: string;
  status: string;
  note: string;
  time?: string;
}): void {
  const payload = { ...event, time: event.time ?? new Date().toISOString() };
  orderEventBus.emit(`order:${event.order_id}`, payload);
  orderEventBus.emit(`user:${event.user_id}`, payload);
}

