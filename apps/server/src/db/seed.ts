import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { count, eq } from "drizzle-orm";
import { CITY_CENTERS } from "@twiggy/shared";
import { getDb, initDatabase, closeDatabase, schema } from "./index.js";
import { runMigrations } from "./migrate.js";
import { REPO_ROOT } from "../env.js";
import { getImageFoodCategories, lookupFood } from "../agent/food-knowledge.js";

interface RawRestaurant {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
}

interface RawDish {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: string;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  rating: number;
}

function resolveDataDir(): string {
  const candidates = [
    path.join(REPO_ROOT, "data"),
    path.join(REPO_ROOT, "twiggy_genie_v1"),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "restaurants.json")) && fs.existsSync(path.join(dir, "dishes.json"))) {
      return dir;
    }
  }
  throw new Error("Dataset files (restaurants.json, dishes.json) not found in data/ or twiggy_genie_v1/.");
}

function hashPasswordScrypt(password: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${derived}`;
}

export async function seedDatabase(options?: { force?: boolean }): Promise<{
  restaurants: number;
  dishes: number;
  seeded: boolean;
}> {
  const db = getDb();
  const [existingRestaurants] = await db.select({ value: count() }).from(schema.restaurants);
  const [existingDishes] = await db.select({ value: count() }).from(schema.dishes);

  const dataDir = resolveDataDir();
  const rawRestaurants: RawRestaurant[] = JSON.parse(
    fs.readFileSync(path.join(dataDir, "restaurants.json"), "utf8"),
  );
  const rawDishes: RawDish[] = JSON.parse(
    fs.readFileSync(path.join(dataDir, "dishes.json"), "utf8"),
  );
  const existingNames = new Set(rawDishes.map((dish) => normalizeDishName(dish.name)));
  const categoriesToAdd = getImageFoodCategories().filter(
    (category) => !existingNames.has(normalizeDishName(imageFoodName(category))),
  );

  if (
    !options?.force &&
    existingRestaurants.value >= rawRestaurants.length &&
    existingDishes.value >= rawDishes.length + categoriesToAdd.length
  ) {
    await ensureDemoUsers();
    return {
      restaurants: existingRestaurants.value,
      dishes: existingDishes.value,
      seeded: false,
    };
  }
  const imageDishes = createImageDishes(rawRestaurants, categoriesToAdd);

  // Batch insert restaurants preserving exact IDs (R001..R120)
  await db
    .insert(schema.restaurants)
    .values(
      rawRestaurants.map((r) => ({
        id: r.id,
        name: r.name,
        city: r.city,
        cuisine: r.cuisine,
        description: r.description,
        lat: r.lat,
        lng: r.lng,
        rating: r.rating,
        openHours: r.open_hours,
        isOpen: r.is_open,
        priceBand: r.price_band,
      })),
    )
    .onConflictDoNothing();

  // Keep original dataset IDs and append image-classification foods with stable IDs.
  const allDishes = [...rawDishes, ...imageDishes];
  const chunkSize = 250;
  for (let i = 0; i < allDishes.length; i += chunkSize) {
    const chunk = allDishes.slice(i, i + chunkSize);
    await db
      .insert(schema.dishes)
      .values(
        chunk.map((d) => ({
          id: d.id,
          restaurantId: d.restaurant_id,
          name: d.name,
          vegType: d.veg_type,
          jainFriendly: d.jain_friendly,
          spiceLevel: d.spice_level,
          allergens: d.allergens ?? [],
          price: d.price,
          prepMinutes: d.prep_minutes,
          rating: d.rating,
        })),
      )
      .onConflictDoNothing();
  }

  await ensureDemoUsers();

  const [finalRestaurants] = await db.select({ value: count() }).from(schema.restaurants);
  const [finalDishes] = await db.select({ value: count() }).from(schema.dishes);

  return {
    restaurants: finalRestaurants.value,
    dishes: finalDishes.value,
    seeded: true,
  };
}

function imageFoodName(category: string): string {
  return category.replace(/_/g, " ").replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
}

function normalizeDishName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function createImageDishes(restaurants: RawRestaurant[], categories: string[]): RawDish[] {
  if (restaurants.length === 0) return [];
  return categories.map((category, index) => {
    const name = imageFoodName(category);
    const facts = lookupFood(name);
    const ingredients = facts?.ingredients ?? [];
    const lowerName = name.toLowerCase();
    const vegType =
      /\b(?:chicken|hot dog|sushi|taco|taquito|burger)\b/i.test(name)
        ? "nonveg"
        : /\bomelette\b/i.test(name)
          ? "egg"
          : "veg";
    const ingredientText = `${name} ${ingredients.join(" ")}`.toLowerCase();
    const allergens = new Set<string>();
    if (/\b(?:wheat|flour|bread|roti|naan|maida|tortilla|semolina|sooji|bun)\b/.test(ingredientText)) {
      allergens.add("gluten");
    }
    if (/\b(?:milk|cream|butter|cheese|paneer|curd|yogurt|ghee)\b/.test(ingredientText)) {
      allergens.add("dairy");
    }
    if (/\beggs?\b/.test(ingredientText)) allergens.add("egg");
    if (/\b(?:soy|tofu)\b/.test(ingredientText)) allergens.add("soy");
    if (/\b(?:almond|cashew|walnut|pistachio)\b/.test(ingredientText)) allergens.add("tree_nut");
    if (/\bpeanuts?\b/.test(ingredientText)) allergens.add("peanut");
    if (/\b(?:shrimp|prawn|crab|lobster)\b/.test(ingredientText)) allergens.add("shellfish");
    if (allergens.size === 0) {
      for (const allergen of ["gluten", "dairy", "egg", "soy", "tree_nut", "peanut", "shellfish"]) {
        allergens.add(allergen);
      }
    }

    return {
      id: `IMG${String(index + 1).padStart(4, "0")}`,
      restaurant_id: restaurants[crypto.randomInt(restaurants.length)].id,
      name,
      veg_type: vegType,
      jain_friendly: false,
      spice_level: lowerName.includes("chicken") || lowerName.includes("taco") ? 2 : 1,
      allergens: [...allergens],
      price: 180 + crypto.randomInt(221),
      prep_minutes: 12 + crypto.randomInt(14),
      rating: Number((3.5 + Math.random() * 1.4).toFixed(1)),
    };
  });
}

async function ensureDemoUsers(): Promise<void> {
  const db = getDb();
  const demoEmail = "demo@twiggy.app";
  const [existing] = await db.select().from(schema.users).where(eq(schema.users.email, demoEmail));
  if (!existing) {
    const center = CITY_CENTERS.Bengaluru;
    await db.insert(schema.users).values({
      id: "usr_demo_veg_peanut",
      email: demoEmail,
      name: "Aarav (Demo)",
      passwordHash: hashPasswordScrypt("demo1234"),
      diet: "veg",
      allergens: ["peanut"],
      budget: 450,
      city: "Bengaluru",
      address: center.address,
      lat: center.lat,
      lng: center.lng,
      isEval: false,
    });
  }
}

// Allow running directly: `npm run seed`
const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));

if (isDirectRun) {
  (async () => {
    await initDatabase();
    await runMigrations();
    const res = await seedDatabase({ force: true });
    console.log(
      `Seed complete: ${res.restaurants} restaurants, ${res.dishes} dishes (seeded=${res.seeded}).`,
    );
    await closeDatabase();
  })().catch((err) => {
    console.error("Seed failed:", err);
    process.exit(1);
  });
}

