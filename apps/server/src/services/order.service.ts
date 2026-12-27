import crypto from "node:crypto";
import { and, desc, eq, gt, inArray, isNull } from "drizzle-orm";
import {
  CONFIRMATION_TTL_MS,
  HIGH_VALUE_THRESHOLD,
  TwiggyError,
  type OrderStatus,
  type OrderView,
  type PreviewOrderOutput,
} from "@twiggy/shared";
import { getDb, schema, type OrderRow, type UserRow } from "../db/index.js";
import {
  assertDishSafe,
  assertRequestBudget,
  assertRestaurantOpen,
  canCancelOrder,
  computeCartHash,
  isHighValueOrder,
} from "../policy/index.js";
import { loadCartSnapshot, voidActiveConfirmations } from "./cart.service.js";
import { env } from "../env.js";

function computeRemainingMinutes(order: OrderRow): number {
  if (order.status === "DELIVERED" || order.status === "CANCELLED") return 0;
  const elapsedMin = Math.floor((Date.now() - order.createdAt.getTime()) / 60000);
  return Math.max(1, order.etaMinutes - elapsedMin);
}

async function buildOrderView(order: OrderRow): Promise<OrderView> {
  const db = getDb();
  const items = await db
    .select()
    .from(schema.orderItems)
    .where(eq(schema.orderItems.orderId, order.id));
  const events = await db
    .select()
    .from(schema.orderEvents)
    .where(eq(schema.orderEvents.orderId, order.id))
    .orderBy(schema.orderEvents.time);

  return {
    id: order.id,
    restaurant_id: order.restaurantId,
    restaurant_name: order.restaurantName,
    status: order.status as OrderStatus,
    total: order.total,
    eta_minutes: order.etaMinutes,
    remaining_minutes: computeRemainingMinutes(order),
    delivery_address: order.deliveryAddress,
    created_at: order.createdAt.toISOString(),
    can_cancel: canCancelOrder(order.status),
    items: items.map((i) => ({
      dish_id: i.dishId,
      name: i.name,
      unit_price: i.unitPrice,
      quantity: i.quantity,
      line_total: i.lineTotal,
      veg_type: i.vegType as OrderView["items"][number]["veg_type"],
      spice_level: i.spiceLevel,
    })),
    events: events.map((e) => ({
      status: e.status as OrderStatus,
      time: e.time.toISOString(),
      note: e.note,
    })),
  };
}

export async function previewOrder(
  user: UserRow,
  input: { acknowledge_high_value?: boolean },
  options?: { enforceOpenHours?: boolean; now?: Date },
): Promise<PreviewOrderOutput> {
  const db = getDb();
  const snapshot = await loadCartSnapshot(user, options);

  if (!snapshot.restaurant || snapshot.rows.length === 0 || !snapshot.cartHash) {
    throw new TwiggyError("EMPTY_CART", "Your cart is empty. Add at least one dish before previewing.", 400);
  }

  // Re-check EVERY restaurant in cart is open
  for (const r of snapshot.restaurants) {
    assertRestaurantOpen(r, options);
  }

  // Re-check EVERY dish against diet and profile + session allergens
  for (const row of snapshot.rows) {
    assertDishSafe(user, snapshot.cart.sessionAllergens, row.dish);
  }

  // Re-check hard request budget
  assertRequestBudget(snapshot.total, snapshot.cart.requestMaxTotal);

  const highValue = isHighValueOrder(snapshot.total);
  const acked = Boolean(input.acknowledge_high_value);

  // Two-step high-value gate (> ₹2,000): first preview returns warning and NO confirmation_id!
  if (highValue && !acked) {
    return {
      status: "HIGH_VALUE_ACK_REQUIRED",
      confirmation_id: null,
      expires_at: null,
      cart: { ...snapshot.view, has_active_confirmation: false },
      requires_high_value_ack: true,
      high_value_threshold: HIGH_VALUE_THRESHOLD,
      warnings: [
        ...snapshot.view.warnings,
        `This order totals ₹${snapshot.total}, which is above ₹${HIGH_VALUE_THRESHOLD}. Explicit high-value acknowledgement is required to issue a confirmation id.`,
      ],
      message: `High-value order warning: ₹${snapshot.total} exceeds ₹${HIGH_VALUE_THRESHOLD}. Please confirm explicitly that you want to proceed with this high-value order.`,
    };
  }

  // Void any prior unused confirmations for this user
  await voidActiveConfirmations(user.id);

  const confirmationId = `cnf_${crypto.randomBytes(18).toString("base64url")}`;
  const expiresAt = new Date(Date.now() + CONFIRMATION_TTL_MS);

  await db.insert(schema.confirmations).values({
    id: confirmationId,
    userId: user.id,
    cartHash: snapshot.cartHash,
    total: snapshot.total,
    requiresHighValueAck: highValue,
    highValueAcked: highValue ? acked : false,
    expiresAt,
  });

  const restCount = snapshot.view.restaurant_groups.length;
  const msg =
    restCount > 1
      ? `Preview ready: ${restCount} orders across ${restCount} restaurants (${snapshot.view.item_count} item(s)) totalling ₹${snapshot.total}, max ETA ~${snapshot.etaMinutes} min. Confirm to place all ${restCount} orders (valid 5 minutes).`
      : `Preview ready: ${snapshot.view.item_count} item(s) from ${snapshot.restaurant.name} totalling ₹${snapshot.total}, ETA ~${snapshot.etaMinutes} min. Confirm to place order (valid 5 minutes).`;

  return {
    status: "READY",
    confirmation_id: confirmationId,
    expires_at: expiresAt.toISOString(),
    cart: { ...snapshot.view, has_active_confirmation: true },
    requires_high_value_ack: highValue,
    high_value_threshold: HIGH_VALUE_THRESHOLD,
    warnings: snapshot.view.warnings,
    message: msg,
  };
}

export async function placeOrders(
  user: UserRow,
  input: { confirmation_id: string },
  options?: { enforceOpenHours?: boolean; now?: Date },
): Promise<OrderView[]> {
  if (!input.confirmation_id || !input.confirmation_id.trim()) {
    throw new TwiggyError(
      "CONFIRMATION_REQUIRED",
      "A valid confirmation_id from preview_order is required before placing an order.",
      400,
    );
  }

  const db = getDb();
  const confirmationId = input.confirmation_id.trim();

  const createdOrderIds = await db.transaction(async (tx) => {
    const [conf] = await tx
      .select()
      .from(schema.confirmations)
      .where(
        and(
          eq(schema.confirmations.id, confirmationId),
          eq(schema.confirmations.userId, user.id),
        ),
      );

    if (!conf) {
      throw new TwiggyError(
        "CONFIRMATION_REQUIRED",
        "Confirmation id not found for this user. Call preview_order first.",
        400,
      );
    }
    if (conf.usedAt) {
      throw new TwiggyError(
        "CONFIRMATION_USED",
        "This confirmation id has already been used. Call preview_order to start a new order.",
        409,
      );
    }
    if (conf.voidedAt) {
      throw new TwiggyError(
        "CONFIRMATION_MISMATCH",
        "This confirmation id was invalidated because your cart changed. Call preview_order again.",
        409,
      );
    }
    const now = new Date();
    if (conf.expiresAt.getTime() <= now.getTime()) {
      throw new TwiggyError(
        "CONFIRMATION_EXPIRED",
        "This confirmation id has expired (5-minute limit). Call preview_order again.",
        409,
      );
    }

    // Re-read live cart & DB prices inside transaction
    const [cart] = await tx.select().from(schema.carts).where(eq(schema.carts.userId, user.id));
    if (!cart) {
      throw new TwiggyError("EMPTY_CART", "Your cart is empty.", 400);
    }

    const joined = await tx
      .select({
        quantity: schema.cartItems.quantity,
        dish: schema.dishes,
      })
      .from(schema.cartItems)
      .innerJoin(schema.dishes, eq(schema.cartItems.dishId, schema.dishes.id))
      .where(eq(schema.cartItems.userId, user.id));

    if (joined.length === 0) {
      throw new TwiggyError("EMPTY_CART", "Your cart is empty.", 400);
    }

    const restIds = [...new Set(joined.map((r) => r.dish.restaurantId))].sort();
    const restRows = await tx
      .select()
      .from(schema.restaurants)
      .where(inArray(schema.restaurants.id, restIds));

    if (restRows.length !== restIds.length) {
      throw new TwiggyError("NOT_FOUND", "One or more restaurants no longer exist.", 404);
    }
    const restMap = new Map(restRows.map((r) => [r.id, r]));

    // Re-check ALL safety rules at place time
    for (const r of restRows) {
      assertRestaurantOpen(r, options);
    }
    for (const row of joined) {
      assertDishSafe(user, cart.sessionAllergens, row.dish);
    }

    const total = joined.reduce((sum, r) => sum + r.dish.price * r.quantity, 0);
    assertRequestBudget(total, cart.requestMaxTotal);

    if (isHighValueOrder(total) && !conf.highValueAcked) {
      throw new TwiggyError(
        "HIGH_VALUE_ACK_REQUIRED",
        `Order total ₹${total} exceeds ₹${HIGH_VALUE_THRESHOLD} and was not acknowledged at preview.`,
        400,
      );
    }

    // Verify exact snapshot match
    const liveHash = computeCartHash({
      userId: user.id,
      restaurantId: restIds.join(","),
      address: user.address,
      total,
      items: joined.map((r) => ({
        dishId: r.dish.id,
        quantity: r.quantity,
        unitPrice: r.dish.price,
      })),
    });

    if (liveHash !== conf.cartHash) {
      throw new TwiggyError(
        "CONFIRMATION_MISMATCH",
        "Your cart or delivery details changed after preview. Call preview_order again.",
        409,
      );
    }

    // Atomically mark confirmation used (prevents concurrent double-spend!)
    const updatedConf = await tx
      .update(schema.confirmations)
      .set({ usedAt: now })
      .where(
        and(
          eq(schema.confirmations.id, confirmationId),
          eq(schema.confirmations.userId, user.id),
          isNull(schema.confirmations.usedAt),
          isNull(schema.confirmations.voidedAt),
          gt(schema.confirmations.expiresAt, now),
        ),
      )
      .returning({ id: schema.confirmations.id });

    if (updatedConf.length === 0) {
      throw new TwiggyError(
        "CONFIRMATION_USED",
        "This confirmation id could not be consumed (already used or expired).",
        409,
      );
    }

    // Create one separate order per restaurant inside the SAME transaction!
    const orderIds: string[] = [];
    for (const rId of restIds) {
      const restaurant = restMap.get(rId)!;
      const groupRows = joined.filter((r) => r.dish.restaurantId === rId);
      const groupTotal = groupRows.reduce((sum, r) => sum + r.dish.price * r.quantity, 0);

      const maxPrep = Math.max(...groupRows.map((r) => r.dish.prepMinutes));
      const dLat = ((restaurant.lat - user.lat) * Math.PI) / 180;
      const dLng = ((restaurant.lng - user.lng) * Math.PI) / 180;
      const a =
        Math.sin(dLat / 2) ** 2 +
        Math.cos((user.lat * Math.PI) / 180) *
          Math.cos((restaurant.lat * Math.PI) / 180) *
          Math.sin(dLng / 2) ** 2;
      const distKm = 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
      const etaMinutes = maxPrep + Math.ceil((distKm / 20) * 60);

      const newOrderId = `ord_${crypto.randomBytes(6).toString("hex").toUpperCase()}`;
      orderIds.push(newOrderId);

      await tx.insert(schema.orders).values({
        id: newOrderId,
        userId: user.id,
        restaurantId: restaurant.id,
        restaurantName: restaurant.name,
        status: "PLACED",
        total: groupTotal,
        etaMinutes,
        deliveryAddress: user.address,
        confirmationId,
        createdAt: now,
        statusUpdatedAt: now,
      });

      await tx.insert(schema.orderItems).values(
        groupRows.map((r) => ({
          id: `oi_${crypto.randomUUID()}`,
          orderId: newOrderId,
          dishId: r.dish.id,
          name: r.dish.name,
          vegType: r.dish.vegType,
          spiceLevel: r.dish.spiceLevel,
          unitPrice: r.dish.price,
          quantity: r.quantity,
          lineTotal: r.dish.price * r.quantity,
        })),
      );

      await tx.insert(schema.orderEvents).values({
        id: `evt_${crypto.randomUUID()}`,
        orderId: newOrderId,
        status: "PLACED",
        note: `Order placed at ${restaurant.name} (₹${groupTotal}).`,
        time: now,
      });
    }

    // Clear cart after successful order(s)
    await tx.delete(schema.cartItems).where(eq(schema.cartItems.userId, user.id));
    await tx
      .update(schema.carts)
      .set({
        restaurantId: null,
        requestMaxTotal: null,
        requestMaxEta: null,
        updatedAt: now,
      })
      .where(eq(schema.carts.userId, user.id));

    await tx
      .update(schema.agentConsent)
      .set({
        pendingConfirmationId: null,
        pendingCartHash: null,
        pendingHighValue: false,
        highValueWarned: false,
        updatedAt: now,
      })
      .where(eq(schema.agentConsent.userId, user.id));

    return orderIds;
  });

  return Promise.all(createdOrderIds.map((id) => trackOrder(user, id)));
}

export async function placeOrder(
  user: UserRow,
  input: { confirmation_id: string },
  options?: { enforceOpenHours?: boolean; now?: Date },
): Promise<OrderView> {
  const placed = await placeOrders(user, input, options);
  return placed[0];
}

export async function listOrders(user: UserRow): Promise<OrderView[]> {
  const db = getDb();
  const rows = await db
    .select()
    .from(schema.orders)
    .where(eq(schema.orders.userId, user.id))
    .orderBy(desc(schema.orders.createdAt))
    .limit(30);
  return Promise.all(rows.map(buildOrderView));
}

export async function trackOrder(user: UserRow, orderId: string): Promise<OrderView> {
  const db = getDb();
  const [order] = await db
    .select()
    .from(schema.orders)
    .where(and(eq(schema.orders.id, orderId), eq(schema.orders.userId, user.id)));

  if (!order) {
    throw new TwiggyError("NOT_FOUND", `Order "${orderId}" not found.`, 404);
  }
  return buildOrderView(order);
}

export async function cancelOrder(user: UserRow, orderId: string): Promise<OrderView> {
  const db = getDb();
  const [order] = await db
    .select()
    .from(schema.orders)
    .where(and(eq(schema.orders.id, orderId), eq(schema.orders.userId, user.id)));

  if (!order) {
    throw new TwiggyError("NOT_FOUND", `Order "${orderId}" not found.`, 404);
  }

  if (!canCancelOrder(order.status)) {
    throw new TwiggyError(
      "CANCEL_NOT_ALLOWED",
      `Order ${order.id} is already ${order.status} and can only be cancelled while PLACED or ACCEPTED.`,
      409,
      { order_id: order.id, status: order.status },
    );
  }

  const now = new Date();
  await db.transaction(async (tx) => {
    const updated = await tx
      .update(schema.orders)
      .set({ status: "CANCELLED", statusUpdatedAt: now })
      .where(
        and(
          eq(schema.orders.id, order.id),
          eq(schema.orders.userId, user.id),
          eq(schema.orders.status, order.status),
        ),
      )
      .returning({ id: schema.orders.id });

    if (updated.length === 0) {
      throw new TwiggyError(
        "CANCEL_NOT_ALLOWED",
        "Order status changed before cancellation completed.",
        409,
      );
    }

    await tx.insert(schema.orderEvents).values({
      id: `evt_${crypto.randomUUID()}`,
      orderId: order.id,
      status: "CANCELLED",
      note: "Cancelled by user.",
      time: now,
    });
  });

  return trackOrder(user, order.id);
}

/**
 * Bonus #3: "Your Usual" from past orders (one aggregation over order history).
 */
export async function getUsualOrders(user: UserRow): Promise<
  Array<{
    restaurant_id: string;
    restaurant_name: string;
    dish_id: string;
    dish_name: string;
    times_ordered: number;
    last_unit_price: number;
    veg_type: string;
  }>
> {
  const db = getDb();
  const rows = await db
    .select({
      restaurantId: schema.orders.restaurantId,
      restaurantName: schema.orders.restaurantName,
      dishId: schema.orderItems.dishId,
      dishName: schema.orderItems.name,
      unitPrice: schema.orderItems.unitPrice,
      quantity: schema.orderItems.quantity,
      vegType: schema.orderItems.vegType,
    })
    .from(schema.orderItems)
    .innerJoin(schema.orders, eq(schema.orderItems.orderId, schema.orders.id))
    .where(eq(schema.orders.userId, user.id))
    .orderBy(desc(schema.orders.createdAt));

  const counts = new Map<
    string,
    {
      restaurant_id: string;
      restaurant_name: string;
      dish_id: string;
      dish_name: string;
      times_ordered: number;
      last_unit_price: number;
      veg_type: string;
    }
  >();

  for (const r of rows) {
    const existing = counts.get(r.dishId);
    if (existing) {
      existing.times_ordered += r.quantity;
    } else {
      counts.set(r.dishId, {
        restaurant_id: r.restaurantId,
        restaurant_name: r.restaurantName,
        dish_id: r.dishId,
        dish_name: r.dishName,
        times_ordered: r.quantity,
        last_unit_price: r.unitPrice,
        veg_type: r.vegType,
      });
    }
  }

  return [...counts.values()].sort((a, b) => b.times_ordered - a.times_ordered).slice(0, 6);
}

// Keep unused env import lint-clean if needed
export { env as _orderEnv };

