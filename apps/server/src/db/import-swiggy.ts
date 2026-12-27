import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { like, count } from "drizzle-orm";
import { CITY_CENTERS, type City } from "@twiggy/shared";
import { getDb, initDatabase, closeDatabase, schema } from "./index.js";
import { runMigrations } from "./migrate.js";
import { REPO_ROOT } from "../env.js";
import {
  classifyAllergens,
  classifyJainFriendly,
  classifySpiceLevel,
  classifyVegType,
  normalizeSwiggyCuisine,
  parseCsvRecords,
} from "./swiggy-classifier.js";

const SWIGGY_CITY_MAP: Record<string, City> = {
  bengaluru: "Bengaluru",
  bangalore: "Bengaluru",
  mumbai: "Mumbai",
  "new delhi": "Delhi",
  delhi: "Delhi",
  hyderabad: "Hyderabad",
  chennai: "Chennai",
  pune: "Pune",
};

const STOP_WORDS = new Set([
  "with",
  "and",
  "the",
  "for",
  "pcs",
  "pc",
  "gm",
  "gms",
  "ml",
  "kg",
  "pack",
  "combo",
  "special",
  "regular",
  "large",
  "small",
  "mini",
  "medium",
  "full",
  "half",
  "extra",
  "served",
  "free",
  "save",
  "upto",
  "meal",
  "meals",
  "off",
  "new",
  "veg",
  "non",
  "nonveg",
]);

function deterministicOffset(key: string, maxOffsetDeg = 0.035): { dLat: number; dLng: number } {
  const hash = crypto.createHash("md5").update(key).digest();
  const a = (hash.readUInt16BE(0) / 65535) * 2 - 1;
  const b = (hash.readUInt16BE(2) / 65535) * 2 - 1;
  return { dLat: a * maxOffsetDeg, dLng: b * maxOffsetDeg };
}

export interface TrainedVocab {
  trained_at: string;
  source_file: string;
  total_rows_scanned: number;
  unique_restaurants_scanned: number;
  cities_in_csv: number;
  dish_terms: string[];
  top_categories: string[];
}

export function resolveSwiggyCsvPath(): string | null {
  const candidates = [
    path.join(REPO_ROOT, "data", "swiggy_all_menus_india.csv"),
    path.join(REPO_ROOT, "swiggy_all_menus_india.csv"),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

export async function trainAndImportSwiggy(options?: {
  force?: boolean;
  maxDishesPerRestaurant?: number;
  vocabOnly?: boolean;
}): Promise<{
  skipped: boolean;
  restaurantsImported: number;
  dishesImported: number;
  vocabTerms: number;
}> {
  const csvPath = resolveSwiggyCsvPath();
  if (!csvPath) {
    return { skipped: true, restaurantsImported: 0, dishesImported: 0, vocabTerms: 0 };
  }

  const vocabPath = path.join(REPO_ROOT, "apps", "server", "src", "agent", "trained-vocab.json");
  let existingSwiggyCount = 0;
  if (!options?.vocabOnly) {
    const db = getDb();
    const [existingSwiggy] = await db
      .select({ value: count() })
      .from(schema.restaurants)
      .where(like(schema.restaurants.id, "RSW%"));
    existingSwiggyCount = existingSwiggy.value;

    if (!options?.force && existingSwiggyCount > 0 && fs.existsSync(vocabPath)) {
      return { skipped: true, restaurantsImported: 0, dishesImported: 0, vocabTerms: 0 };
    }
  }

  const raw = fs.readFileSync(csvPath, "utf8");
  const records = parseCsvRecords(raw);
  if (records.length <= 1) {
    return { skipped: true, restaurantsImported: 0, dishesImported: 0, vocabTerms: 0 };
  }

  const unigramFreq = new Map<string, number>();
  const bigramFreq = new Map<string, number>();
  const catFreq = new Map<string, number>();
  const allCities = new Set<string>();
  const allRestKeys = new Set<string>();

  type ParsedDish = {
    name: string;
    category: string;
    price: number;
    rating: number;
    ratingCount: number;
  };
  type RestBucket = {
    city: City;
    name: string;
    location: string;
    dishes: ParsedDish[];
    seenDishNames: Set<string>;
  };

  const restMap = new Map<string, RestBucket>();

  // Skip header row (index 0)
  for (let i = 1; i < records.length; i++) {
    const cols = records[i];
    if (cols.length < 7) continue;
    const rawCity = (cols[1] ?? "").trim();
    const restName = (cols[2] ?? "").trim();
    const location = (cols[3] ?? "").trim();
    const category = (cols[4] ?? "").trim() || "Recommended";
    const dishName = (cols[5] ?? "").trim();
    const rawPrice = Number.parseFloat(cols[6] ?? "0");
    const rawRating = Number.parseFloat(cols[7] ?? "0");
    const rawRatingCount = Number.parseInt(cols[8] ?? "0", 10) || 0;

    if (!rawCity || !restName || !dishName || !Number.isFinite(rawPrice) || rawPrice <= 0) {
      continue;
    }

    allCities.add(rawCity);
    allRestKeys.add(`${rawCity}|${restName}|${location}`);
    catFreq.set(category, (catFreq.get(category) ?? 0) + 1);

    // Train vocabulary from ALL 197k+ rows across India
    const tokens = dishName
      .toLowerCase()
      .replace(/[^a-z\s]/g, " ")
      .split(/\s+/)
      .filter((t) => t.length >= 3 && !STOP_WORDS.has(t));
    for (const t of tokens) {
      unigramFreq.set(t, (unigramFreq.get(t) ?? 0) + 1);
    }
    for (let j = 0; j < tokens.length - 1; j++) {
      const bg = `${tokens[j]} ${tokens[j + 1]}`;
      bigramFreq.set(bg, (bigramFreq.get(bg) ?? 0) + 1);
    }

    // Import restaurants belonging to our supported cities
    const mappedCity = SWIGGY_CITY_MAP[rawCity.toLowerCase()];
    if (!mappedCity) continue;

    const restKey = `${mappedCity}|${restName}|${location}`;
    let bucket = restMap.get(restKey);
    if (!bucket) {
      bucket = {
        city: mappedCity,
        name: location ? `${restName} (${location})` : restName,
        location,
        dishes: [],
        seenDishNames: new Set(),
      };
      restMap.set(restKey, bucket);
    }

    const dedupeKey = dishName.toLowerCase();
    if (bucket.seenDishNames.has(dedupeKey)) continue;
    bucket.seenDishNames.add(dedupeKey);

    bucket.dishes.push({
      name: dishName,
      category,
      price: Math.max(20, Math.round(rawPrice)),
      rating: Number.isFinite(rawRating) && rawRating > 0 ? Math.min(5, Math.round(rawRating * 10) / 10) : 4.1,
      ratingCount: rawRatingCount,
    });
  }

  // Save trained vocabulary artifact
  const topBigrams = [...bigramFreq.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 80)
    .map(([k]) => k);
  const topUnigrams = [...unigramFreq.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 100)
    .map(([k]) => k);
  const dishTerms = [...new Set([...topBigrams, ...topUnigrams])];
  const topCategories = [...catFreq.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 40)
    .map(([k]) => k);

  const vocab: TrainedVocab = {
    trained_at: new Date().toISOString(),
    source_file: "data/swiggy_all_menus_india.csv",
    total_rows_scanned: records.length - 1,
    unique_restaurants_scanned: allRestKeys.size,
    cities_in_csv: allCities.size,
    dish_terms: dishTerms,
    top_categories: topCategories,
  };
  fs.mkdirSync(path.dirname(vocabPath), { recursive: true });
  fs.writeFileSync(vocabPath, JSON.stringify(vocab, null, 2));

  // If vocabOnly or Swiggy restaurants are already imported and not forcing, stop after training vocab
  if (options?.vocabOnly || (!options?.force && existingSwiggyCount > 0)) {
    return {
      skipped: false,
      restaurantsImported: 0,
      dishesImported: 0,
      vocabTerms: dishTerms.length,
    };
  }

  const db = getDb();

  const maxPerRest = options?.maxDishesPerRestaurant ?? 35;
  const restaurantInserts: Array<typeof schema.restaurants.$inferInsert> = [];
  const dishInserts: Array<typeof schema.dishes.$inferInsert> = [];

  let rSeq = 1;
  let dSeq = 1;

  for (const [restKey, bucket] of restMap.entries()) {
    if (bucket.dishes.length === 0) continue;
    const restId = `RSW${String(rSeq++).padStart(4, "0")}`;
    const center = CITY_CENTERS[bucket.city];
    const { dLat, dLng } = deterministicOffset(restKey);

    // Pick top dishes by ratingCount, rating, and variety
    const selected = [...bucket.dishes]
      .sort((a, b) => b.ratingCount - a.ratingCount || b.rating - a.rating || a.price - b.price)
      .slice(0, maxPerRest);

    const avgPrice = selected.reduce((s, d) => s + d.price, 0) / selected.length;
    const priceBand = avgPrice < 160 ? 1 : avgPrice < 280 ? 2 : avgPrice < 450 ? 3 : 4;

    const rated = selected.filter((d) => d.rating > 0);
    const avgRating =
      rated.length > 0
        ? Math.round((rated.reduce((s, d) => s + d.rating, 0) / rated.length) * 10) / 10
        : 4.1;

    // Infer dominant cuisine from selected dishes
    const cuisineCounts = new Map<string, number>();
    for (const d of selected) {
      const c = normalizeSwiggyCuisine(d.category, d.name);
      cuisineCounts.set(c, (cuisineCounts.get(c) ?? 0) + 1);
    }
    const primaryCuisine =
      [...cuisineCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "North Indian";

    restaurantInserts.push({
      id: restId,
      name: bucket.name,
      city: bucket.city,
      cuisine: primaryCuisine,
      description: `${primaryCuisine} favourites in ${bucket.city}.`,
      lat: Number((center.lat + dLat).toFixed(5)),
      lng: Number((center.lng + dLng).toFixed(5)),
      rating: avgRating,
      openHours: "10:00-23:00",
      isOpen: true,
      priceBand,
    });

    for (const d of selected) {
      const vegType = classifyVegType(d.name, d.category);
      const jainFriendly = classifyJainFriendly(d.name, d.category, vegType);
      const allergens = classifyAllergens(d.name, d.category, vegType);
      const spiceLevel = classifySpiceLevel(d.name, d.category);
      const prepMinutes = spiceLevel === 0 ? 10 : d.price > 300 ? 20 : 15;

      dishInserts.push({
        id: `DSW${String(dSeq++).padStart(5, "0")}`,
        restaurantId: restId,
        name: d.name,
        vegType,
        jainFriendly,
        spiceLevel,
        allergens,
        price: d.price,
        prepMinutes,
        rating: d.rating,
      });
    }
  }

  // Batch insert in chunks
  const restChunk = 200;
  for (let i = 0; i < restaurantInserts.length; i += restChunk) {
    await db
      .insert(schema.restaurants)
      .values(restaurantInserts.slice(i, i + restChunk))
      .onConflictDoNothing();
  }

  const dishChunk = 300;
  for (let i = 0; i < dishInserts.length; i += dishChunk) {
    await db
      .insert(schema.dishes)
      .values(dishInserts.slice(i, i + dishChunk))
      .onConflictDoNothing();
  }

  return {
    skipped: false,
    restaurantsImported: restaurantInserts.length,
    dishesImported: dishInserts.length,
    vocabTerms: dishTerms.length,
  };
}

// Allow running directly: `npm run train:swiggy`
const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));

if (isDirectRun) {
  const vocabOnly = process.argv.includes("--vocab-only");
  (async () => {
    if (!vocabOnly) {
      await initDatabase();
      await runMigrations();
    }
    const res = await trainAndImportSwiggy({ force: true, vocabOnly });
    console.log(
      `Swiggy train & import complete: ${res.restaurantsImported} restaurants, ${res.dishesImported} dishes, ${res.vocabTerms} trained dish terms.`,
    );
    if (!vocabOnly) {
      await closeDatabase();
    }
  })().catch((err) => {
    console.error("Swiggy import failed:", err);
    process.exit(1);
  });
}
