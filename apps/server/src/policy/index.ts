import crypto from "node:crypto";
import {
  CANCELLABLE_STATUSES,
  HIGH_VALUE_THRESHOLD,
  TwiggyError,
  estimateEtaMinutes,
  haversineKm,
  isWithinOpenHours,
  mergeAllergens,
  type Allergen,
  type Diet,
  type OrderStatus,
  type SafeDish,
  type SafeRestaurant,
} from "@twiggy/shared";
import type { DishRow, RestaurantRow, UserRow } from "../db/schema.js";
import { env } from "../env.js";
import { formatIngredientAvoidanceNote, verifiedAvoidanceLabels } from "../agent/food-knowledge.js";

export interface RestaurantPolicyOptions {
  enforceOpenHours?: boolean;
  now?: Date;
}

export function isDietAllowed(diet: Diet | string, dish: Pick<DishRow, "vegType" | "jainFriendly">): boolean {
  switch (diet) {
    case "veg":
      return dish.vegType === "veg";
    case "jain":
      return dish.vegType === "veg" && dish.jainFriendly === true;
    case "eggetarian":
      return dish.vegType === "veg" || dish.vegType === "egg";
    case "nonveg":
    default:
      return true;
  }
}

export function getEffectiveAllergens(
  profileAllergens: readonly string[],
  sessionAllergens: readonly string[] = [],
): Allergen[] {
  return mergeAllergens(profileAllergens, sessionAllergens);
}

export function findBlockedAllergens(
  profileAllergens: readonly string[],
  sessionAllergens: readonly string[],
  dishAllergens: readonly string[],
): Allergen[] {
  const blocked = new Set(getEffectiveAllergens(profileAllergens, sessionAllergens));
  const overlaps: Allergen[] = [];
  for (const a of dishAllergens) {
    if (blocked.has(a as Allergen)) {
      overlaps.push(a as Allergen);
    }
  }
  return [...new Set(overlaps)].sort();
}

export function checkRestaurantAvailability(
  restaurant: Pick<RestaurantRow, "id" | "name" | "isOpen" | "openHours">,
  options?: RestaurantPolicyOptions,
): { allowed: boolean; reason?: "RESTAURANT_CLOSED" | "OUTSIDE_OPEN_HOURS"; message?: string } {
  if (!restaurant.isOpen) {
    return {
      allowed: false,
      reason: "RESTAURANT_CLOSED",
      message: `${restaurant.name} (${restaurant.id}) is currently closed and not accepting orders.`,
    };
  }
  const enforceHours = options?.enforceOpenHours ?? env.ENFORCE_OPEN_HOURS;
  if (enforceHours) {
    const now = options?.now ?? new Date();
    if (!isWithinOpenHours(restaurant.openHours, now)) {
      return {
        allowed: false,
        reason: "OUTSIDE_OPEN_HOURS",
        message: `${restaurant.name} (${restaurant.id}) is outside its open hours (${restaurant.openHours} IST).`,
      };
    }
  }
  return { allowed: true };
}

export function assertRestaurantOpen(
  restaurant: Pick<RestaurantRow, "id" | "name" | "isOpen" | "openHours">,
  options?: RestaurantPolicyOptions,
): void {
  const check = checkRestaurantAvailability(restaurant, options);
  if (!check.allowed) {
    throw new TwiggyError(
      check.reason ?? "RESTAURANT_CLOSED",
      check.message ?? "Restaurant is closed.",
      400,
      { restaurant_id: restaurant.id, open_hours: restaurant.openHours, is_open: restaurant.isOpen },
    );
  }
}

export function checkDishSafety(
  diet: Diet | string,
  profileAllergens: readonly string[],
  sessionAllergens: readonly string[],
  dish: Pick<DishRow, "id" | "name" | "vegType" | "jainFriendly" | "allergens">,
): { allowed: boolean; code?: "DIET_BLOCKED" | "ALLERGEN_BLOCKED"; message?: string; blockedAllergens?: Allergen[] } {
  if (!isDietAllowed(diet, dish)) {
    const detail =
      diet === "jain"
        ? `is not Jain-friendly`
        : `is ${dish.vegType}, which is not allowed for a ${diet} diet`;
    return {
      allowed: false,
      code: "DIET_BLOCKED",
      message: `"${dish.name}" (${dish.id}) ${detail}.`,
    };
  }

  const overlaps = findBlockedAllergens(profileAllergens, sessionAllergens, dish.allergens);
  if (overlaps.length > 0) {
    return {
      allowed: false,
      code: "ALLERGEN_BLOCKED",
      message: `"${dish.name}" (${dish.id}) contains blocked allergen(s): ${overlaps.join(", ")}.`,
      blockedAllergens: overlaps,
    };
  }

  const effectiveAllergens = getEffectiveAllergens(profileAllergens, sessionAllergens);
  if (verifiedAvoidanceLabels(dish.name, effectiveAllergens) === null) {
    return {
      allowed: false,
      code: "ALLERGEN_BLOCKED",
      message: `"${dish.name}" has no verified ingredient record confirming it avoids blocked allergen(s): ${effectiveAllergens.join(", ")}.`,
      blockedAllergens: effectiveAllergens,
    };
  }

  return { allowed: true };
}

export function assertDishSafe(
  user: Pick<UserRow, "diet" | "allergens">,
  sessionAllergens: readonly string[],
  dish: Pick<DishRow, "id" | "name" | "vegType" | "jainFriendly" | "allergens">,
): void {
  const result = checkDishSafety(user.diet, user.allergens, sessionAllergens, dish);
  if (!result.allowed) {
    throw new TwiggyError(
      result.code ?? "ALLERGEN_BLOCKED",
      result.message ?? "Dish violates dietary or allergen rules.",
      400,
      {
        dish_id: dish.id,
        dish_name: dish.name,
        diet: user.diet,
        ...(result.blockedAllergens ? { blocked_allergens: result.blockedAllergens } : {}),
      },
    );
  }
}

export function isHighValueOrder(total: number): boolean {
  return total > HIGH_VALUE_THRESHOLD;
}

export function checkBudget(
  total: number,
  requestMaxTotal: number | null | undefined,
  profileBudget: number | null | undefined,
): { hardExceeded: boolean; profileWarning: string | null } {
  if (requestMaxTotal !== null && requestMaxTotal !== undefined && total > requestMaxTotal) {
    return { hardExceeded: true, profileWarning: null };
  }
  if (profileBudget !== null && profileBudget !== undefined && total > profileBudget) {
    return {
      hardExceeded: false,
      profileWarning: `Cart total ₹${total} exceeds your profile budget of ₹${profileBudget}.`,
    };
  }
  return { hardExceeded: false, profileWarning: null };
}

export function assertRequestBudget(total: number, requestMaxTotal: number | null | undefined): void {
  if (requestMaxTotal !== null && requestMaxTotal !== undefined && total > requestMaxTotal) {
    throw new TwiggyError(
      "BUDGET_EXCEEDED",
      `Cart total ₹${total} exceeds your request budget of ₹${requestMaxTotal}. Remove an item or choose a lower-priced option.`,
      400,
      { total, request_max_total: requestMaxTotal },
    );
  }
}

export function canCancelOrder(status: OrderStatus | string): boolean {
  return CANCELLABLE_STATUSES.includes(status as OrderStatus);
}

/**
 * Deterministic SHA-256 hash of the exact order snapshot.
 * Any change to items, quantities, DB prices, restaurant, or delivery address changes the hash
 * and invalidates any existing confirmation_id.
 */
export function computeCartHash(input: {
  userId: string;
  restaurantId: string;
  address: string;
  total: number;
  items: Array<{ dishId: string; quantity: number; unitPrice: number }>;
}): string {
  const sortedItems = [...input.items]
    .sort((a, b) => a.dishId.localeCompare(b.dishId))
    .map((item) => ({
      dishId: item.dishId,
      quantity: item.quantity,
      unitPrice: item.unitPrice,
    }));
  const canonical = JSON.stringify({
    userId: input.userId,
    restaurantId: input.restaurantId,
    address: input.address,
    total: input.total,
    items: sortedItems,
  });
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

/**
 * Strip untrusted free-text fields (specifically `description`, which contains prompt injections)
 * so they NEVER reach the model or tool outputs.
 */
export function sanitizeRestaurantForModel(
  restaurant: RestaurantRow,
  userLat: number,
  userLng: number,
  avgPrepMinutes = 20,
): SafeRestaurant {
  const distanceKm = haversineKm(userLat, userLng, restaurant.lat, restaurant.lng);
  return {
    id: restaurant.id,
    name: restaurant.name,
    city: restaurant.city,
    cuisine: restaurant.cuisine,
    lat: restaurant.lat,
    lng: restaurant.lng,
    rating: restaurant.rating,
    open_hours: restaurant.openHours,
    is_open: restaurant.isOpen,
    price_band: restaurant.priceBand,
    distance_km: distanceKm,
    eta_minutes: estimateEtaMinutes(avgPrepMinutes, distanceKm),
  };
}

export function sanitizeDishForModel(
  dish: DishRow,
  effectiveAllergens: readonly string[] = [],
): SafeDish {
  return {
    id: dish.id,
    restaurant_id: dish.restaurantId,
    name: dish.name,
    veg_type: dish.vegType as SafeDish["veg_type"],
    jain_friendly: dish.jainFriendly,
    spice_level: dish.spiceLevel,
    allergens: dish.allergens as Allergen[],
    ...(effectiveAllergens.length > 0
      ? { ingredient_check: formatIngredientAvoidanceNote(dish.name, [...effectiveAllergens]) }
      : {}),
    price: dish.price,
    prep_minutes: dish.prepMinutes,
    rating: dish.rating,
  };
}

export function buildSafetyBadges(input: {
  diet: string;
  effectiveAllergens: readonly string[];
  requestMaxTotal?: number | null;
  requestMaxEta?: number | null;
  profileBudget?: number | null;
  total?: number;
  etaMinutes?: number | null;
}): string[] {
  const badges: string[] = [];
  if (input.diet === "jain") badges.push("Jain-safe");
  else if (input.diet === "veg") badges.push("Veg-only");
  else if (input.diet === "eggetarian") badges.push("Eggetarian");
  else badges.push("All diets");

  for (const allergen of input.effectiveAllergens) {
    badges.push(`No ${allergen.replace("_", " ")}`);
  }

  if (input.requestMaxTotal) {
    const within = input.total === undefined || input.total <= input.requestMaxTotal;
    badges.push(within ? `Within ₹${input.requestMaxTotal}` : `Over ₹${input.requestMaxTotal}`);
  } else if (input.profileBudget && input.total !== undefined && input.total > 0) {
    badges.push(
      input.total <= input.profileBudget
        ? `Within ₹${input.profileBudget} budget`
        : `Above ₹${input.profileBudget} budget`,
    );
  }

  if (input.requestMaxEta && input.etaMinutes !== null && input.etaMinutes !== undefined) {
    badges.push(
      input.etaMinutes <= input.requestMaxEta
        ? `ETA ≤ ${input.requestMaxEta}m`
        : `ETA ${input.etaMinutes}m > ${input.requestMaxEta}m`,
    );
  }

  badges.push("Open-only");
  return badges;
}

