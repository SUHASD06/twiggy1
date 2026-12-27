import { and, asc, desc, eq, gte, ilike, inArray, lte, not, or, sql } from "drizzle-orm";
import {
  TwiggyError,
  estimateEtaMinutes,
  haversineKm,
  normalizeAllergens,
  normalizeCity,
  type SafeDish,
  type SafeRestaurant,
  type SearchRestaurantsInput,
  type GetMenuInput,
} from "@twiggy/shared";
import { getDb, schema, type DishRow, type UserRow } from "../db/index.js";
import {
  checkDishSafety,
  checkRestaurantAvailability,
  getEffectiveAllergens,
  sanitizeDishForModel,
  sanitizeRestaurantForModel,
} from "../policy/index.js";
import { classifyFoodType, type FoodType } from "./food-types.js";

export interface SearchRestaurantResult {
  restaurant: SafeRestaurant;
  safe_dishes: SafeDish[];
  matching_dish_count: number;
  hidden_dish_count: number;
}

export async function searchRestaurants(
  user: UserRow,
  rawInput: Partial<SearchRestaurantsInput>,
  options?: { enforceOpenHours?: boolean; now?: Date },
): Promise<{
  city: string;
  effective_allergens: string[];
  results: SearchRestaurantResult[];
  total_found: number;
  note?: string;
}> {
  const db = getDb();
  const city = rawInput.city ? normalizeCity(rawInput.city) : user.city;
  const [cart] = await db
    .select({ sessionAllergens: schema.carts.sessionAllergens })
    .from(schema.carts)
    .where(eq(schema.carts.userId, user.id));
  const sessionAllergens = normalizeAllergens([
    ...(cart?.sessionAllergens ?? []),
    ...(rawInput.extra_allergens ?? []),
  ]);
  const effectiveAllergens = getEffectiveAllergens(user.allergens, sessionAllergens);
  const limit = Math.min(Math.max(rawInput.limit ?? 8, 1), 20);
  const requestedFoodTypes: FoodType[] =
    rawInput.food_types?.length ? rawInput.food_types : ["meal"];

  // Build SQL restaurant filter (ALWAYS filter is_open = true for search)
  const restConditions = [eq(schema.restaurants.isOpen, true)];
  if (rawInput.restaurant_id) {
    restConditions.push(eq(schema.restaurants.id, rawInput.restaurant_id));
  } else {
    restConditions.push(eq(schema.restaurants.city, city));
  }
  if (rawInput.cuisine && rawInput.cuisine.trim()) {
    restConditions.push(ilike(schema.restaurants.cuisine, `%${rawInput.cuisine.trim()}%`));
  }
  if (rawInput.min_rating !== undefined) {
    restConditions.push(gte(schema.restaurants.rating, rawInput.min_rating));
  }

  const candidateRestaurants = await db
    .select()
    .from(schema.restaurants)
    .where(and(...restConditions))
    .orderBy(desc(schema.restaurants.rating), asc(schema.restaurants.id));

  // Filter open hours if enabled
  const openRestaurants = candidateRestaurants.filter(
    (r) => checkRestaurantAvailability(r, options).allowed,
  );

  if (openRestaurants.length === 0) {
    return {
      city,
      effective_allergens: effectiveAllergens,
      results: [],
      total_found: 0,
      note: rawInput.restaurant_id
        ? `Restaurant ${rawInput.restaurant_id} is closed or not found.`
        : `No open restaurants matched your filters in ${city}.`,
    };
  }

  const restIds = openRestaurants.map((r) => r.id);

  // Fetch ALL dishes for open restaurants to compute hidden counts accurately,
  // while pushing diet & allergen exclusions into SQL for defense-in-depth.
  const allDishesForOpen = await db
    .select()
    .from(schema.dishes)
    .where(inArray(schema.dishes.restaurantId, restIds));

  // Secondary SQL safety query (defense-in-depth: filter in SQL AND re-check in code!)
  const requestedVegType =
    rawInput.veg_type ??
    (rawInput.nonveg_only ? "nonveg" : rawInput.veg_only ? "veg" : undefined);

  const sqlDishConds = [inArray(schema.dishes.restaurantId, restIds)];
  if (user.diet === "veg" || rawInput.veg_only) {
    sqlDishConds.push(eq(schema.dishes.vegType, "veg"));
  } else if (user.diet === "jain" || rawInput.jain_only) {
    sqlDishConds.push(eq(schema.dishes.vegType, "veg"));
    sqlDishConds.push(eq(schema.dishes.jainFriendly, true));
  } else if (user.diet === "eggetarian") {
    sqlDishConds.push(inArray(schema.dishes.vegType, ["veg", "egg"]));
  }
  if (requestedVegType) {
    sqlDishConds.push(eq(schema.dishes.vegType, requestedVegType));
  }
  if (effectiveAllergens.length > 0) {
    // Postgres array overlap: NOT (allergens && ARRAY[...]::text[])
    const arrLiteral = sql`ARRAY[${sql.join(
      effectiveAllergens.map((a) => sql`${a}`),
      sql`, `,
    )}]::text[]`;
    sqlDishConds.push(not(sql`${schema.dishes.allergens} && ${arrLiteral}`));
  }
  if (rawInput.max_price !== undefined) {
    sqlDishConds.push(lte(schema.dishes.price, rawInput.max_price));
  }
  if (rawInput.max_spice !== undefined) {
    sqlDishConds.push(lte(schema.dishes.spiceLevel, rawInput.max_spice));
  }
  if (rawInput.min_spice !== undefined) {
    sqlDishConds.push(gte(schema.dishes.spiceLevel, rawInput.min_spice));
  }

  const sqlSafeDishes = await db
    .select()
    .from(schema.dishes)
    .where(and(...sqlDishConds))
    .orderBy(desc(schema.dishes.rating), asc(schema.dishes.price));

  const queryTerm = rawInput.query?.trim().toLowerCase() || "";
  const dishesByRestAll = new Map<string, DishRow[]>();
  for (const d of allDishesForOpen) {
    const list = dishesByRestAll.get(d.restaurantId) ?? [];
    list.push(d);
    dishesByRestAll.set(d.restaurantId, list);
  }

  const dishesByRestSql = new Map<string, DishRow[]>();
  for (const d of sqlSafeDishes) {
    const list = dishesByRestSql.get(d.restaurantId) ?? [];
    list.push(d);
    dishesByRestSql.set(d.restaurantId, list);
  }

  const results: SearchRestaurantResult[] = [];
  for (const r of openRestaurants) {
    const allForRest = dishesByRestAll.get(r.id) ?? [];
    const sqlCandidates = dishesByRestSql.get(r.id) ?? [];

    // Code re-check of every candidate dish (defense-in-depth!)
    let safeDishes = sqlCandidates.filter((d) => {
      const check = checkDishSafety(user.diet, user.allergens, sessionAllergens, d);
      if (!check.allowed) return false;
      if (rawInput.veg_only && d.vegType !== "veg") return false;
      if (rawInput.nonveg_only && d.vegType !== "nonveg") return false;
      if (requestedVegType && d.vegType !== requestedVegType) return false;
      if (rawInput.jain_only && (!d.jainFriendly || d.vegType !== "veg")) return false;
      return true;
    });
    safeDishes = safeDishes.filter((dish) =>
      requestedFoodTypes.includes(classifyFoodType(dish.name, r.cuisine)),
    );

    const distanceKm = haversineKm(user.lat, user.lng, r.lat, r.lng);
    if (rawInput.max_eta !== undefined) {
      safeDishes = safeDishes
        .filter((d) => estimateEtaMinutes(d.prepMinutes, distanceKm) <= rawInput.max_eta!)
        .sort((a, b) => a.prepMinutes - b.prepMinutes || b.rating - a.rating || a.price - b.price);
    }

    // If a dish/name query is supplied, match restaurant name/cuisine OR dish name
    let matchingDishes = safeDishes;
    if (queryTerm) {
      const restMatches =
        r.name.toLowerCase().includes(queryTerm) ||
        r.cuisine.toLowerCase().includes(queryTerm);
      const dishMatches = safeDishes.filter((d) =>
        queryTerm
          .split(/\s+/)
          .filter(Boolean)
          .every((token) => d.name.toLowerCase().includes(token)),
      );
      if (dishMatches.length > 0) {
        matchingDishes = dishMatches;
      } else if (!restMatches) {
        continue;
      }
    }

    // Count how many dishes were hidden purely due to diet/allergens
    const hiddenDishCount = allForRest.filter(
      (d) => !checkDishSafety(user.diet, user.allergens, sessionAllergens, d).allowed,
    ).length;

    // Skip restaurants with 0 matching safe dishes unless specifically requested by restaurant_id
    if (matchingDishes.length === 0 && !rawInput.restaurant_id) {
      continue;
    }

    const avgPrep =
      matchingDishes.length > 0
        ? Math.round(matchingDishes.reduce((acc, d) => acc + d.prepMinutes, 0) / matchingDishes.length)
        : 20;

    // Sanitize restaurant — description is NEVER returned!
    const safeRest = sanitizeRestaurantForModel(r, user.lat, user.lng, avgPrep);
    if (matchingDishes.length > 0) {
      safeRest.eta_minutes = estimateEtaMinutes(matchingDishes[0].prepMinutes, distanceKm);
      if (rawInput.max_eta !== undefined && safeRest.eta_minutes > rawInput.max_eta) continue;
    }

    results.push({
      restaurant: safeRest,
      safe_dishes: matchingDishes
        .slice(0, 6)
        .map((dish) => sanitizeDishForModel(dish, effectiveAllergens)),
      matching_dish_count: matchingDishes.length,
      hidden_dish_count: hiddenDishCount,
    });
  }

  // Sort: restaurants with matching dishes first, then rating desc, ETA asc
  results.sort((a, b) => {
    if (rawInput.max_eta !== undefined) {
      if (a.restaurant.eta_minutes !== b.restaurant.eta_minutes) {
        return a.restaurant.eta_minutes - b.restaurant.eta_minutes;
      }
    }
    return b.restaurant.rating - a.restaurant.rating;
  });

  const sliced = results.slice(0, limit);
  return {
    city,
    effective_allergens: effectiveAllergens,
    results: sliced,
    total_found: results.length,
    ...(sliced.length === 0
      ? {
          note: `No safe dishes found matching your filters in ${city} with diet=${user.diet} and blocked allergens=[${effectiveAllergens.join(", ")}].`,
        }
      : {}),
  };
}

export async function getMenu(
  user: UserRow,
  rawInput: GetMenuInput,
  options?: { enforceOpenHours?: boolean; now?: Date },
): Promise<{
  restaurant: SafeRestaurant;
  dishes: SafeDish[];
  hidden_dish_count: number;
  total_dish_count: number;
  effective_allergens: string[];
  is_orderable: boolean;
  closed_reason: string | null;
}> {
  const db = getDb();
  const [restaurant] = await db
    .select()
    .from(schema.restaurants)
    .where(or(eq(schema.restaurants.id, rawInput.restaurant_id), ilike(schema.restaurants.name, rawInput.restaurant_id)))
    .limit(1);

  if (!restaurant) {
    throw new TwiggyError("NOT_FOUND", `Restaurant "${rawInput.restaurant_id}" not found.`, 404);
  }

  const [cart] = await db
    .select({ sessionAllergens: schema.carts.sessionAllergens })
    .from(schema.carts)
    .where(eq(schema.carts.userId, user.id));
  const sessionAllergens = normalizeAllergens([
    ...(cart?.sessionAllergens ?? []),
    ...(rawInput.extra_allergens ?? []),
  ]);
  const effectiveAllergens = getEffectiveAllergens(user.allergens, sessionAllergens);

  const allDishes = await db
    .select()
    .from(schema.dishes)
    .where(eq(schema.dishes.restaurantId, restaurant.id))
    .orderBy(desc(schema.dishes.rating), asc(schema.dishes.price));

  const safeDishes: DishRow[] = [];
  let hiddenCount = 0;

  for (const dish of allDishes) {
    const check = checkDishSafety(user.diet, user.allergens, sessionAllergens, dish);
    if (!check.allowed) {
      hiddenCount += 1;
      continue;
    }
    safeDishes.push(dish);
  }

  let filtered = safeDishes;
  if (rawInput.jain_only) {
    filtered = filtered.filter((dish) => dish.vegType === "veg" && dish.jainFriendly);
  }
  if (rawInput.veg_type) {
    filtered = filtered.filter((d) => d.vegType === rawInput.veg_type);
  }
  if (rawInput.query?.trim()) {
    const q = rawInput.query.trim().toLowerCase();
    filtered = filtered.filter((d) => d.name.toLowerCase().includes(q));
  }
  if (rawInput.max_price !== undefined) {
    filtered = filtered.filter((d) => d.price <= rawInput.max_price!);
  }
  if (rawInput.max_spice !== undefined) {
    filtered = filtered.filter((d) => d.spiceLevel <= rawInput.max_spice!);
  }
  if (rawInput.min_spice !== undefined) {
    filtered = filtered.filter((d) => d.spiceLevel >= rawInput.min_spice!);
  }

  const availability = checkRestaurantAvailability(restaurant, options);
  const avgPrep =
    filtered.length > 0
      ? Math.round(filtered.reduce((a, b) => a + b.prepMinutes, 0) / filtered.length)
      : 20;

  return {
    restaurant: sanitizeRestaurantForModel(restaurant, user.lat, user.lng, avgPrep),
    dishes: filtered.map((dish) => sanitizeDishForModel(dish, effectiveAllergens)),
    hidden_dish_count: hiddenCount,
    total_dish_count: allDishes.length,
    effective_allergens: effectiveAllergens,
    is_orderable: availability.allowed,
    closed_reason: availability.allowed ? null : availability.message ?? "Closed",
  };
}

export async function listCities(): Promise<string[]> {
  const db = getDb();
  const rows = await db
    .selectDistinct({ city: schema.restaurants.city })
    .from(schema.restaurants)
    .orderBy(asc(schema.restaurants.city));
  return rows.map((r) => r.city);
}

export async function listCuisines(): Promise<string[]> {
  const db = getDb();
  const rows = await db
    .selectDistinct({ cuisine: schema.restaurants.cuisine })
    .from(schema.restaurants)
    .orderBy(asc(schema.restaurants.cuisine));
  return rows.map((r) => r.cuisine);
}

