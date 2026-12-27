import { and, eq, gt, inArray, isNull } from "drizzle-orm";
import {
  TwiggyError,
  estimateEtaMinutes,
  haversineKm,
  mergeAllergens,
  normalizeAllergens,
  type AddToCartInput,
  type Allergen,
  type CartView,
  type UpdateCartConstraintsInput,
} from "@twiggy/shared";
import { getDb, schema, type CartRow, type DishRow, type RestaurantRow, type UserRow } from "../db/index.js";
import {
  assertDishSafe,
  assertRequestBudget,
  assertRestaurantOpen,
  buildSafetyBadges,
  checkBudget,
  checkRestaurantAvailability,
  computeCartHash,
  getEffectiveAllergens,
} from "../policy/index.js";

async function ensureCart(userId: string): Promise<CartRow> {
  const db = getDb();
  const [existing] = await db.select().from(schema.carts).where(eq(schema.carts.userId, userId));
  if (existing) return existing;
  const [created] = await db
    .insert(schema.carts)
    .values({
      userId,
      restaurantId: null,
      requestMaxTotal: null,
      requestMaxEta: null,
      sessionAllergens: [],
    })
    .returning();
  return created;
}

export async function voidActiveConfirmations(userId: string): Promise<void> {
  const db = getDb();
  await db
    .update(schema.confirmations)
    .set({ voidedAt: new Date() })
    .where(
      and(
        eq(schema.confirmations.userId, userId),
        isNull(schema.confirmations.usedAt),
        isNull(schema.confirmations.voidedAt),
      ),
    );
  await db
    .update(schema.agentConsent)
    .set({
      pendingConfirmationId: null,
      pendingCartHash: null,
      pendingHighValue: false,
      highValueWarned: false,
      updatedAt: new Date(),
    })
    .where(eq(schema.agentConsent.userId, userId));
}

export interface InternalCartSnapshot {
  cart: CartRow;
  restaurant: RestaurantRow | null;
  restaurants: RestaurantRow[];
  rows: Array<{ dish: DishRow; quantity: number }>;
  total: number;
  etaMinutes: number | null;
  distanceKm: number | null;
  cartHash: string | null;
  view: CartView;
}

export async function loadCartSnapshot(
  user: UserRow,
  options?: { enforceOpenHours?: boolean; now?: Date },
): Promise<InternalCartSnapshot> {
  const db = getDb();
  const cart = await ensureCart(user.id);
  const effectiveAllergens = getEffectiveAllergens(user.allergens, cart.sessionAllergens);

  const joined = await db
    .select({
      quantity: schema.cartItems.quantity,
      dish: schema.dishes,
    })
    .from(schema.cartItems)
    .innerJoin(schema.dishes, eq(schema.cartItems.dishId, schema.dishes.id))
    .where(eq(schema.cartItems.userId, user.id));

  // Load ALL distinct restaurants represented in the cart (supports multi-restaurant orders!)
  const restIds = [...new Set(joined.map((j) => j.dish.restaurantId))];
  const restaurantRows: RestaurantRow[] =
    restIds.length > 0
      ? await db
          .select()
          .from(schema.restaurants)
          .where(inArray(schema.restaurants.id, restIds))
      : cart.restaurantId
        ? await db
            .select()
            .from(schema.restaurants)
            .where(eq(schema.restaurants.id, cart.restaurantId))
        : [];

  const restMap = new Map(restaurantRows.map((r) => [r.id, r]));
  const primaryRestaurant =
    (cart.restaurantId ? restMap.get(cart.restaurantId) : undefined) ??
    restaurantRows[0] ??
    null;

  const items = joined
    .sort((a, b) => a.dish.id.localeCompare(b.dish.id))
    .map(({ dish, quantity }) => ({
      dish_id: dish.id,
      restaurant_id: dish.restaurantId,
      name: dish.name,
      veg_type: dish.vegType as CartView["items"][number]["veg_type"],
      jain_friendly: dish.jainFriendly,
      spice_level: dish.spiceLevel,
      allergens: dish.allergens as Allergen[],
      unit_price: dish.price,
      quantity,
      line_total: dish.price * quantity,
      prep_minutes: dish.prepMinutes,
    }));

  // Group items by restaurant for multi-order checkout
  const restaurantGroups: CartView["restaurant_groups"] = [];
  const orderedRestIds = [...new Set(items.map((i) => i.restaurant_id!))].sort();
  for (const rId of orderedRestIds) {
    const r = restMap.get(rId);
    if (!r) continue;
    const gItems = items.filter((i) => i.restaurant_id === rId);
    const gSubtotal = gItems.reduce((sum, i) => sum + i.line_total, 0);
    const gCount = gItems.reduce((sum, i) => sum + i.quantity, 0);
    const gDist = haversineKm(user.lat, user.lng, r.lat, r.lng);
    const gMaxPrep = Math.max(...gItems.map((i) => i.prep_minutes));
    restaurantGroups.push({
      restaurant: {
        id: r.id,
        name: r.name,
        city: r.city,
        cuisine: r.cuisine,
        rating: r.rating,
        open_hours: r.openHours,
        is_open: r.isOpen,
        distance_km: gDist,
      },
      items: gItems,
      item_count: gCount,
      subtotal: gSubtotal,
      eta_minutes: estimateEtaMinutes(gMaxPrep, gDist),
    });
  }

  const total = items.reduce((sum, i) => sum + i.line_total, 0);
  const itemCount = items.reduce((sum, i) => sum + i.quantity, 0);
  const distanceKm = primaryRestaurant
    ? haversineKm(user.lat, user.lng, primaryRestaurant.lat, primaryRestaurant.lng)
    : null;
  const etaMinutes =
    restaurantGroups.length > 0
      ? Math.max(...restaurantGroups.map((g) => g.eta_minutes))
      : null;

  const warnings: string[] = [];
  for (const r of restaurantRows) {
    const avail = checkRestaurantAvailability(r, options);
    if (!avail.allowed && avail.message) {
      warnings.push(avail.message);
    }
  }
  const budgetCheck = checkBudget(total, cart.requestMaxTotal, user.budget);
  if (budgetCheck.hardExceeded && cart.requestMaxTotal) {
    warnings.push(`Cart total ₹${total} exceeds hard request limit of ₹${cart.requestMaxTotal}.`);
  } else if (budgetCheck.profileWarning) {
    warnings.push(budgetCheck.profileWarning);
  }
  if (total > 2000) {
    warnings.push(`High-value order (₹${total} > ₹2,000). Explicit high-value acknowledgement is required before placing.`);
  }
  if (cart.requestMaxEta && etaMinutes !== null && etaMinutes > cart.requestMaxEta) {
    warnings.push(`Estimated ETA (${etaMinutes} min) exceeds your target of ${cart.requestMaxEta} min.`);
  }

  const cartHash =
    primaryRestaurant && items.length > 0
      ? computeCartHash({
          userId: user.id,
          restaurantId: orderedRestIds.join(","),
          address: user.address,
          total,
          items: joined.map((j) => ({
            dishId: j.dish.id,
            quantity: j.quantity,
            unitPrice: j.dish.price,
          })),
        })
      : null;

  const now = new Date();
  const [activeConf] = cartHash
    ? await db
        .select({ id: schema.confirmations.id })
        .from(schema.confirmations)
        .where(
          and(
            eq(schema.confirmations.userId, user.id),
            eq(schema.confirmations.cartHash, cartHash),
            isNull(schema.confirmations.usedAt),
            isNull(schema.confirmations.voidedAt),
            gt(schema.confirmations.expiresAt, now),
          ),
        )
        .limit(1)
    : [];

  const safetyBadges = buildSafetyBadges({
    diet: user.diet,
    effectiveAllergens,
    requestMaxTotal: cart.requestMaxTotal,
    requestMaxEta: cart.requestMaxEta,
    profileBudget: user.budget,
    total,
    etaMinutes,
  });

  const view: CartView = {
    restaurant: primaryRestaurant
      ? {
          id: primaryRestaurant.id,
          name: primaryRestaurant.name,
          city: primaryRestaurant.city,
          cuisine: primaryRestaurant.cuisine,
          rating: primaryRestaurant.rating,
          open_hours: primaryRestaurant.openHours,
          is_open: primaryRestaurant.isOpen,
          distance_km: distanceKm ?? 0,
        }
      : null,
    restaurant_groups: restaurantGroups,
    items,
    item_count: itemCount,
    total,
    eta_minutes: etaMinutes,
    request_max_total: cart.requestMaxTotal,
    request_max_eta: cart.requestMaxEta,
    session_allergens: cart.sessionAllergens as Allergen[],
    effective_allergens: effectiveAllergens,
    delivery_address: user.address,
    warnings,
    safety_badges: safetyBadges,
    has_active_confirmation: Boolean(activeConf),
  };

  return {
    cart,
    restaurant: primaryRestaurant,
    restaurants: restaurantRows,
    rows: joined,
    total,
    etaMinutes,
    distanceKm,
    cartHash,
    view,
  };
}

export async function viewCart(
  user: UserRow,
  options?: { enforceOpenHours?: boolean; now?: Date },
): Promise<CartView> {
  const snapshot = await loadCartSnapshot(user, options);
  return snapshot.view;
}

export async function updateCartConstraints(
  user: UserRow,
  input: UpdateCartConstraintsInput,
): Promise<CartView> {
  const db = getDb();
  const cart = await ensureCart(user.id);

  // Chat can ADD allergen limits, NEVER remove profile or existing session allergens.
  const additions = normalizeAllergens(input.extra_allergens);
  const nextSessionAllergens = mergeAllergens(cart.sessionAllergens, additions);

  const nextMaxTotal =
    input.max_total === undefined ? cart.requestMaxTotal : input.max_total;
  const nextMaxEta =
    input.max_eta === undefined ? cart.requestMaxEta : input.max_eta;

  await db
    .update(schema.carts)
    .set({
      sessionAllergens: nextSessionAllergens,
      requestMaxTotal: nextMaxTotal,
      requestMaxEta: nextMaxEta,
      updatedAt: new Date(),
    })
    .where(eq(schema.carts.userId, user.id));

  await voidActiveConfirmations(user.id);
  return viewCart(user);
}

export async function clearCart(user: UserRow): Promise<CartView> {
  const db = getDb();
  await ensureCart(user.id);
  await db.delete(schema.cartItems).where(eq(schema.cartItems.userId, user.id));
  await db
    .update(schema.carts)
    .set({
      restaurantId: null,
      requestMaxTotal: null,
      requestMaxEta: null,
      updatedAt: new Date(),
    })
    .where(eq(schema.carts.userId, user.id));
  await voidActiveConfirmations(user.id);
  return viewCart(user);
}

export async function addToCart(
  user: UserRow,
  input: AddToCartInput,
  options?: { enforceOpenHours?: boolean; now?: Date },
): Promise<CartView> {
  const db = getDb();
  const cart = await ensureCart(user.id);

  const [dish] = await db.select().from(schema.dishes).where(eq(schema.dishes.id, input.dish_id));
  if (!dish) {
    throw new TwiggyError("NOT_FOUND", `Dish "${input.dish_id}" not found.`, 404);
  }

  const [restaurant] = await db
    .select()
    .from(schema.restaurants)
    .where(eq(schema.restaurants.id, dish.restaurantId));
  if (!restaurant) {
    throw new TwiggyError("NOT_FOUND", `Restaurant for dish "${input.dish_id}" not found.`, 404);
  }

  // Merge any extra allergens passed with the request (chat can add, never remove)
  const extraAllergens = normalizeAllergens(input.extra_allergens);
  const nextSessionAllergens = mergeAllergens(cart.sessionAllergens, extraAllergens);

  // Removal path: mode="set" with quantity=0 removes the item (no need to block on allergen/closed!)
  const [existingItem] = await db
    .select()
    .from(schema.cartItems)
    .where(and(eq(schema.cartItems.userId, user.id), eq(schema.cartItems.dishId, dish.id)));

  if (input.mode === "set" && input.quantity === 0) {
    if (existingItem) {
      await db
        .delete(schema.cartItems)
        .where(and(eq(schema.cartItems.userId, user.id), eq(schema.cartItems.dishId, dish.id)));
      const remaining = await db
        .select({ restaurantId: schema.dishes.restaurantId })
        .from(schema.cartItems)
        .innerJoin(schema.dishes, eq(schema.cartItems.dishId, schema.dishes.id))
        .where(eq(schema.cartItems.userId, user.id));
      const nextRestId =
        remaining.length === 0
          ? null
          : remaining.some((r) => r.restaurantId === cart.restaurantId)
            ? cart.restaurantId
            : remaining[0].restaurantId;
      await db
        .update(schema.carts)
        .set({
          restaurantId: nextRestId,
          updatedAt: new Date(),
        })
        .where(eq(schema.carts.userId, user.id));
      await voidActiveConfirmations(user.id);
    }
    return viewCart(user, options);
  }

  if (input.mode === "add" && input.quantity === 0) {
    return viewCart(user, options);
  }

  // SAFETY CHECK 1: Restaurant must be open (and within IST hours if enabled)
  assertRestaurantOpen(restaurant, options);

  // SAFETY CHECK 2: Diet & Allergens (profile + session + request additions)
  assertDishSafe(user, nextSessionAllergens, dish);

  // SAFETY CHECK 3: Single restaurant per cart by default (MCP spec),
  // OR multi-restaurant grouping when `allow_multi_restaurant: true` is passed.
  const existingItems = await db
    .select({
      dishId: schema.cartItems.dishId,
      quantity: schema.cartItems.quantity,
      price: schema.dishes.price,
      restaurantId: schema.dishes.restaurantId,
    })
    .from(schema.cartItems)
    .innerJoin(schema.dishes, eq(schema.cartItems.dishId, schema.dishes.id))
    .where(eq(schema.cartItems.userId, user.id));

  const hasOtherRestaurant =
    existingItems.length > 0 && existingItems.some((item) => item.restaurantId !== restaurant.id);
  const allowMulti = Boolean(input.allow_multi_restaurant);
  const switchingRestaurant = hasOtherRestaurant && !allowMulti;

  if (switchingRestaurant && !input.replace_cart) {
    const currentRestId = existingItems[0]?.restaurantId ?? cart.restaurantId!;
    const [currentRest] = await db
      .select({ id: schema.restaurants.id, name: schema.restaurants.name })
      .from(schema.restaurants)
      .where(eq(schema.restaurants.id, currentRestId));
    throw new TwiggyError(
      "DIFFERENT_RESTAURANT",
      `Your cart already has items from ${currentRest?.name ?? currentRestId}. Confirm replacing the cart to order from ${restaurant.name}.`,
      409,
      {
        current_restaurant_id: currentRestId,
        current_restaurant_name: currentRest?.name ?? currentRestId,
        new_restaurant_id: restaurant.id,
        new_restaurant_name: restaurant.name,
      },
    );
  }

  const nextQty =
    input.mode === "set"
      ? input.quantity
      : (switchingRestaurant && input.replace_cart ? 0 : (existingItem?.quantity ?? 0)) + input.quantity;

  // Compute projected total from DB prices
  const projectedRequestMax =
    input.max_total !== undefined ? input.max_total : cart.requestMaxTotal;

  let projectedTotal = 0;
  if (switchingRestaurant && input.replace_cart) {
    projectedTotal = dish.price * nextQty;
  } else {
    for (const row of existingItems) {
      if (row.dishId === dish.id) continue;
      projectedTotal += row.price * row.quantity;
    }
    projectedTotal += dish.price * nextQty;
  }

  // SAFETY CHECK 4: Hard request budget saved on cart
  assertRequestBudget(projectedTotal, projectedRequestMax);

  // Persist atomically inside transaction
  await db.transaction(async (tx) => {
    if (switchingRestaurant && input.replace_cart) {
      await tx.delete(schema.cartItems).where(eq(schema.cartItems.userId, user.id));
    }

    await tx
      .update(schema.carts)
      .set({
        restaurantId:
          allowMulti && existingItems.length > 0 && cart.restaurantId
            ? cart.restaurantId
            : restaurant.id,
        sessionAllergens: nextSessionAllergens,
        requestMaxTotal: projectedRequestMax,
        updatedAt: new Date(),
      })
      .where(eq(schema.carts.userId, user.id));

    const existingSame =
      !(switchingRestaurant && input.replace_cart) &&
      existingItems.some((item) => item.dishId === dish.id);

    if (existingSame) {
      await tx
        .update(schema.cartItems)
        .set({ quantity: nextQty })
        .where(and(eq(schema.cartItems.userId, user.id), eq(schema.cartItems.dishId, dish.id)));
    } else {
      await tx.insert(schema.cartItems).values({
        userId: user.id,
        dishId: dish.id,
        quantity: nextQty,
      });
    }
  });

  // Any cart change voids existing confirmations
  await voidActiveConfirmations(user.id);
  return viewCart(user, options);
}

