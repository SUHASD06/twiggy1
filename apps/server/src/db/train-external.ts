import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CITY_CENTERS, type City } from "@twiggy/shared";
import { REPO_ROOT } from "../env.js";
import { getDb, initDatabase, closeDatabase, schema } from "./index.js";
import { runMigrations } from "./migrate.js";
import {
  classifyAllergens,
  classifyJainFriendly,
  classifySpiceLevel,
  classifyVegType,
  normalizeSwiggyCuisine,
  parseCsvRecords,
} from "./swiggy-classifier.js";

const MAX_RESTAURANTS_PER_CITY = 350;
const MAX_DISHES_PER_RESTAURANT = 24;
const CARRY = 5000;

const SLUG_TO_CITY: Record<string, City> = {
  bangalore: "Bengaluru",
  bengaluru: "Bengaluru",
  mumbai: "Mumbai",
  bombay: "Mumbai",
  delhi: "Delhi",
  "new-delhi": "Delhi",
  hyderabad: "Hyderabad",
  chennai: "Chennai",
  madras: "Chennai",
  pune: "Pune",
};

const STOP_WORDS = new Set([
  "with", "and", "the", "for", "pcs", "pc", "gm", "gms", "ml", "kg", "pack", "combo",
  "special", "regular", "large", "small", "mini", "medium", "full", "half", "extra",
  "served", "free", "save", "upto", "meal", "meals", "off", "new", "veg", "non", "nonveg",
]);

const SOURCES = [
  "data/data.json",
  "data/swiggy.csv",
  "data/zomato_dataset.csv",
  "data/zomato_dataset_0.csv",
];

function markerPath(): string {
  return path.join(REPO_ROOT, "data", "catalog-train-marker.json");
}

function vocabPath(): string {
  return path.join(REPO_ROOT, "apps", "server", "src", "agent", "trained-vocab.json");
}

function mapCityName(raw: string): City | null {
  const c = raw.trim().toLowerCase();
  if (!c) return null;
  if (c.includes("bengaluru") || c.includes("bangalore")) return "Bengaluru";
  if (c.includes("mumbai") || c === "bombay") return "Mumbai";
  if (c === "delhi" || c === "new delhi" || c.includes("new delhi")) return "Delhi";
  if (c.includes("hyderabad")) return "Hyderabad";
  if (c.includes("chennai") || c === "madras") return "Chennai";
  if (c.includes("pune")) return "Pune";
  return null;
}

function offsetFor(key: string): { dLat: number; dLng: number } {
  const hash = crypto.createHash("md5").update(key).digest();
  const a = (hash.readUInt16BE(0) / 65535) * 2 - 1;
  const b = (hash.readUInt16BE(2) / 65535) * 2 - 1;
  return { dLat: a * 0.035, dLng: b * 0.035 };
}

function noteTokens(freq: Map<string, number>, bigrams: Map<string, number>, text: string): void {
  const tokens = text
    .toLowerCase()
    .replace(/[^a-z\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 3 && !STOP_WORDS.has(t));
  for (const t of tokens) freq.set(t, (freq.get(t) ?? 0) + 1);
  for (let i = 0; i < tokens.length - 1; i++) {
    const bg = `${tokens[i]} ${tokens[i + 1]}`;
    bigrams.set(bg, (bigrams.get(bg) ?? 0) + 1);
  }
}

interface PendingDish {
  name: string;
  vegLabel: string;
  price: number;
  category: string;
}

interface PendingRest {
  city: City;
  swiggyId: string;
  name: string;
  cuisine: string;
  dishes: PendingDish[];
  seen: Set<string>;
}

export async function trainExternalDatasets(options?: { force?: boolean }): Promise<{
  skipped: boolean;
  rowsScanned: number;
  restaurantsImported: number;
  dishesImported: number;
  vocabTerms: number;
}> {
  const marker = markerPath();
  if (!options?.force && fs.existsSync(marker)) {
    return { skipped: true, rowsScanned: 0, restaurantsImported: 0, dishesImported: 0, vocabTerms: 0 };
  }

  const unigrams = new Map<string, number>();
  const bigrams = new Map<string, number>();
  let rowsScanned = 0;
  let restaurantsImported = 0;
  let dishesImported = 0;

  const db = getDb();
  const pendingRests: Array<typeof schema.restaurants.$inferInsert> = [];
  const pendingDishes: Array<typeof schema.dishes.$inferInsert> = [];

  async function flush(): Promise<void> {
    if (pendingRests.length === 0 && pendingDishes.length === 0) return;
    const rests = pendingRests.splice(0, pendingRests.length);
    const dishes = pendingDishes.splice(0, pendingDishes.length);
    for (let i = 0; i < rests.length; i += 100) {
      await db.insert(schema.restaurants).values(rests.slice(i, i + 100)).onConflictDoNothing();
    }
    for (let i = 0; i < dishes.length; i += 200) {
      await db.insert(schema.dishes).values(dishes.slice(i, i + 200)).onConflictDoNothing();
    }
  }

  function pushRestaurant(rest: PendingRest): void {
    if (rest.dishes.length === 0) return;
    const restId = `RSG${rest.swiggyId}`;
    const center = CITY_CENTERS[rest.city];
    const { dLat, dLng } = offsetFor(restId);
    const prices = rest.dishes.map((d) => d.price);
    const avg = prices.reduce((s, p) => s + p, 0) / prices.length;
    const cuisine =
      normalizeSwiggyCuisine(rest.cuisine, rest.dishes[0]?.name ?? "") || rest.cuisine || "North Indian";
    pendingRests.push({
      id: restId,
      name: rest.name.slice(0, 180),
      city: rest.city,
      cuisine,
      description: `${cuisine} menu from Swiggy (${rest.city}).`,
      lat: Number((center.lat + dLat).toFixed(5)),
      lng: Number((center.lng + dLng).toFixed(5)),
      rating: 4.1,
      openHours: "10:00-23:00",
      isOpen: true,
      priceBand: avg < 160 ? 1 : avg < 280 ? 2 : avg < 450 ? 3 : 4,
    });
    rest.dishes.forEach((d, idx) => {
      const fromName = classifyVegType(d.name, d.category);
      let resolved: "veg" | "egg" | "nonveg" = "veg";
      if (/non/i.test(d.vegLabel)) resolved = fromName === "egg" ? "egg" : "nonveg";
      else if (fromName === "egg") resolved = "egg";
      pendingDishes.push({
        id: `DSG${rest.swiggyId}${String(idx + 1).padStart(2, "0")}`,
        restaurantId: restId,
        name: d.name.slice(0, 180),
        vegType: resolved,
        jainFriendly: classifyJainFriendly(d.name, d.category, resolved),
        spiceLevel: classifySpiceLevel(d.name, d.category),
        allergens: classifyAllergens(d.name, d.category, resolved),
        price: d.price,
        prepMinutes: resolved === "nonveg" ? 22 : 14,
        rating: 4.2,
      });
    });
    restaurantsImported += 1;
    dishesImported += rest.dishes.length;
  }

  const dataJson = path.join(REPO_ROOT, "data", "data.json");
  if (fs.existsSync(dataJson)) {
    console.log("[train] scanning data.json (this can take a minute)...");
    await scanDataJson(dataJson, unigrams, bigrams, (rest) => {
      pushRestaurant(rest);
    }, async () => {
      if (pendingRests.length >= 80) await flush();
    }, (n) => {
      rowsScanned += n;
    });
    await flush();
  }

  scanZomatoItems(unigrams, bigrams, (n) => {
    rowsScanned += n;
  }, (restId, city, name, cuisine, dishes) => {
    if (dishes.length === 0) return;
    const center = CITY_CENTERS[city];
    const { dLat, dLng } = offsetFor(restId);
    const avg = dishes.reduce((s, d) => s + d.price, 0) / dishes.length;
    pendingRests.push({
      id: restId,
      name: name.slice(0, 180),
      city,
      cuisine,
      description: `${cuisine} from Zomato (${city}).`,
      lat: Number((center.lat + dLat).toFixed(5)),
      lng: Number((center.lng + dLng).toFixed(5)),
      rating: 4.0,
      openHours: "11:00-23:00",
      isOpen: true,
      priceBand: avg < 160 ? 1 : avg < 280 ? 2 : avg < 450 ? 3 : 4,
    });
    dishes.forEach((d, idx) => {
      const vegType = classifyVegType(d.name, cuisine);
      pendingDishes.push({
        id: `DZM${restId.slice(3)}${String(idx + 1).padStart(2, "0")}`.slice(0, 24),
        restaurantId: restId,
        name: d.name.slice(0, 180),
        vegType,
        jainFriendly: classifyJainFriendly(d.name, cuisine, vegType),
        spiceLevel: classifySpiceLevel(d.name, cuisine),
        allergens: classifyAllergens(d.name, cuisine, vegType),
        price: d.price,
        prepMinutes: vegType === "nonveg" ? 22 : 14,
        rating: 4.1,
      });
    });
    restaurantsImported += 1;
    dishesImported += dishes.length;
  });
  await flush();

  scanLooseCsvs(unigrams, bigrams, (n) => {
    rowsScanned += n;
  });

  const topBigrams = [...bigrams.entries()].sort((a, b) => b[1] - a[1]).slice(0, 120).map(([k]) => k);
  const topUnigrams = [...unigrams.entries()].sort((a, b) => b[1] - a[1]).slice(0, 160).map(([k]) => k);
  const dishTerms = [...new Set([...topBigrams, ...topUnigrams])];

  let existing: { dish_terms?: string[]; top_categories?: string[] } = {};
  if (fs.existsSync(vocabPath())) {
    try {
      existing = JSON.parse(fs.readFileSync(vocabPath(), "utf8"));
    } catch {
      existing = {};
    }
  }
  const mergedTerms = [...new Set([...(existing.dish_terms ?? []), ...dishTerms])].slice(0, 280);
  fs.mkdirSync(path.dirname(vocabPath()), { recursive: true });
  fs.writeFileSync(
    vocabPath(),
    JSON.stringify(
      {
        trained_at: new Date().toISOString(),
        source_file: SOURCES.join(", "),
        sources: SOURCES,
        total_rows_scanned: rowsScanned,
        dish_terms: mergedTerms,
        top_categories: existing.top_categories ?? [],
      },
      null,
      2,
    ),
  );

  fs.writeFileSync(
    marker,
    JSON.stringify({ trained_at: new Date().toISOString(), sources: SOURCES, rowsScanned, restaurantsImported, dishesImported }, null, 2),
  );

  return {
    skipped: false,
    rowsScanned,
    restaurantsImported,
    dishesImported,
    vocabTerms: mergedTerms.length,
  };
}

async function scanDataJson(
  file: string,
  unigrams: Map<string, number>,
  bigrams: Map<string, number>,
  onRest: (rest: PendingRest) => void,
  onBatch: () => Promise<void>,
  onRows: (n: number) => void,
): Promise<void> {
  const linkRe = /swiggy\.com\/city\/([a-z0-9-]+)/g;
  const restRe =
    /"(\d{4,9})"\s*:\s*\{\s*"name"\s*:\s*"([^"\\]{2,160})"\s*,\s*"rating"\s*:\s*"[^"]*"\s*,\s*"rating_count"\s*:\s*"[^"]*"\s*,\s*"cost"\s*:\s*"[^"]*"\s*,\s*"address"\s*:\s*"(?:[^"\\]|\\.)*"\s*,\s*"cuisine"\s*:\s*"([^"\\]*)"/g;
  const dishRe =
    /"([^"\\]{2,90})"\s*:\s*\{\s*"price"\s*:\s*"(\d+(?:\.\d+)?)"\s*,\s*"veg_or_non_veg"\s*:\s*"(Veg|Non-veg|Non-Veg|non-veg)"/gi;

  const counts: Record<string, number> = {};
  let city: City | null = null;
  let category = "Recommended";
  let rest: PendingRest | null = null;
  let scannedBytes = 0;

  const finishRest = () => {
    if (!rest) return;
    onRest(rest);
    rest = null;
  };

  const handle = async (slice: string) => {
    type Ev = { at: number; kind: "link" | "rest" | "dish" | "cat"; a: string; b?: string; c?: string };
    const events: Ev[] = [];
    for (const re of [linkRe, restRe, dishRe]) re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = linkRe.exec(slice))) events.push({ at: m.index, kind: "link", a: m[1] });
    while ((m = restRe.exec(slice))) events.push({ at: m.index, kind: "rest", a: m[1], b: m[2], c: m[3] });
    while ((m = dishRe.exec(slice))) events.push({ at: m.index, kind: "dish", a: m[1], b: m[2], c: m[3] });
    events.sort((x, y) => x.at - y.at);

    let dishCount = 0;
    for (const ev of events) {
      if (ev.kind === "link") {
        finishRest();
        city = SLUG_TO_CITY[ev.a] ?? null;
        category = "Recommended";
      } else if (ev.kind === "rest") {
        finishRest();
        if (!city) continue;
        counts[city] = counts[city] ?? 0;
        if (counts[city] >= MAX_RESTAURANTS_PER_CITY) {
          rest = null;
          continue;
        }
        counts[city] += 1;
        rest = {
          city,
          swiggyId: ev.a,
          name: ev.b ?? "Restaurant",
          cuisine: (ev.c ?? "North Indian").split(",")[0]?.trim() || "North Indian",
          dishes: [],
          seen: new Set(),
        };
        category = "Recommended";
      } else if (ev.kind === "dish") {
        const name = ev.a;
        noteTokens(unigrams, bigrams, name);
        dishCount += 1;
        if (!rest) continue;
        if (rest.dishes.length >= MAX_DISHES_PER_RESTAURANT) continue;
        const key = name.toLowerCase();
        if (rest.seen.has(key)) continue;
        const price = Math.round(Number(ev.b));
        if (!Number.isFinite(price) || price < 15 || price > 8000) continue;
        rest.seen.add(key);
        rest.dishes.push({ name, vegLabel: ev.c ?? "Veg", price, category });
      }
    }
    onRows(dishCount);
    await onBatch();
  };

  await new Promise<void>((resolve, reject) => {
    const stream = fs.createReadStream(file, { highWaterMark: 1024 * 1024 });
    let carry = "";
    let chain = Promise.resolve();
    let loggedAt = 0;
    stream.on("data", (chunk: Buffer | string) => {
      stream.pause();
      const text = carry + chunk.toString("utf8");
      const cut = Math.max(0, text.length - CARRY);
      const slice = text.slice(0, cut);
      carry = text.slice(cut);
      scannedBytes += typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.length;
      if (scannedBytes - loggedAt >= 100 * 1024 * 1024) {
        loggedAt = scannedBytes;
        console.log(`[train] data.json ${(scannedBytes / (1024 * 1024)).toFixed(0)} MB`);
      }
      chain = chain
        .then(() => handle(slice))
        .then(() => {
          stream.resume();
        })
        .catch((err) => {
          stream.destroy(err as Error);
        });
    });
    stream.on("end", () => {
      chain
        .then(() => handle(carry))
        .then(() => {
          finishRest();
          resolve();
        })
        .catch(reject);
    });
    stream.on("error", reject);
  });
}

function scanZomatoItems(
  unigrams: Map<string, number>,
  bigrams: Map<string, number>,
  onRows: (n: number) => void,
  emit: (
    restId: string,
    city: City,
    name: string,
    cuisine: string,
    dishes: Array<{ name: string; price: number }>,
  ) => void,
): void {
  const file = path.join(REPO_ROOT, "data", "zomato_dataset_0.csv");
  if (!fs.existsSync(file)) return;
  console.log("[train] scanning zomato_dataset_0.csv...");
  const rows = parseCsvRecords(fs.readFileSync(file, "utf8"));
  if (rows.length <= 1) return;
  const header = rows[0].map((h) => h.trim().toLowerCase());
  const idx = (name: string) => header.findIndex((h) => h.replace(/\s+/g, " ") === name);
  const iName = idx("restaurant name");
  const iCuisine = header.findIndex((h) => h.startsWith("cuisine"));
  const iCity = idx("city");
  const iItem = idx("item name");
  const iPrice = idx("prices");
  if (iName < 0 || iCity < 0 || iItem < 0 || iPrice < 0) return;

  const perCity = new Map<City, number>();
  const buckets = new Map<string, { city: City; name: string; cuisine: string; dishes: Array<{ name: string; price: number }>; seen: Set<string> }>();

  let used = 0;
  for (let r = 1; r < rows.length; r++) {
    const cols = rows[r];
    const city = mapCityName(cols[iCity] ?? "");
    const item = (cols[iItem] ?? "").trim();
    const restName = (cols[iName] ?? "").trim();
    const price = Math.round(Number(String(cols[iPrice] ?? "").replace(/[^\d.]/g, "")));
    if (!item) continue;
    noteTokens(unigrams, bigrams, item);
    used += 1;
    if (!city || !restName || !Number.isFinite(price) || price < 15 || price > 8000) continue;
    const key = `${city}|${restName.toLowerCase()}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      const n = perCity.get(city) ?? 0;
      if (n >= MAX_RESTAURANTS_PER_CITY) continue;
      perCity.set(city, n + 1);
      bucket = {
        city,
        name: restName,
        cuisine: ((cols[iCuisine] ?? "North Indian").split(",")[0] ?? "North Indian").trim() || "North Indian",
        dishes: [],
        seen: new Set(),
      };
      buckets.set(key, bucket);
    }
    const dedupe = item.toLowerCase();
    if (bucket.seen.has(dedupe) || bucket.dishes.length >= MAX_DISHES_PER_RESTAURANT) continue;
    bucket.seen.add(dedupe);
    bucket.dishes.push({ name: item, price });
  }
  onRows(used);

  for (const [key, bucket] of buckets) {
    const id = `RZM${crypto.createHash("md5").update(key).digest("hex").slice(0, 10)}`;
    const cuisine = normalizeSwiggyCuisine(bucket.cuisine, bucket.dishes[0]?.name ?? "");
    emit(id, bucket.city, bucket.name, cuisine, bucket.dishes);
  }
}

function scanLooseCsvs(
  unigrams: Map<string, number>,
  bigrams: Map<string, number>,
  onRows: (n: number) => void,
): void {
  const swiggy = path.join(REPO_ROOT, "data", "swiggy.csv");
  if (fs.existsSync(swiggy)) {
    console.log("[train] scanning swiggy.csv...");
    const rows = parseCsvRecords(fs.readFileSync(swiggy, "utf8"));
    let n = 0;
    for (let i = 1; i < rows.length; i++) {
      const cuisine = rows[i][6] ?? "";
      const name = rows[i][1] ?? "";
      if (!cuisine && !name) continue;
      noteTokens(unigrams, bigrams, `${name} ${cuisine}`);
      n += 1;
    }
    onRows(n);
  }

  const zomato = path.join(REPO_ROOT, "data", "zomato_dataset.csv");
  if (fs.existsSync(zomato)) {
    console.log("[train] scanning zomato_dataset.csv...");
    const rows = parseCsvRecords(fs.readFileSync(zomato, "utf8"));
    let n = 0;
    for (let i = 1; i < rows.length; i++) {
      const name = rows[i][0] ?? "";
      const cuisine = rows[i][2] ?? "";
      if (!name && !cuisine) continue;
      noteTokens(unigrams, bigrams, `${name} ${cuisine}`);
      n += 1;
    }
    onRows(n);
  }
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));

if (isDirectRun) {
  (async () => {
    await initDatabase();
    await runMigrations();
    const res = await trainExternalDatasets({ force: true });
    console.log(
      `Catalog train complete: scanned ${res.rowsScanned}, imported ${res.restaurantsImported} restaurants / ${res.dishesImported} dishes, ${res.vocabTerms} vocab terms.`,
    );
    await closeDatabase();
  })().catch((err) => {
    console.error("Catalog train failed:", err);
    process.exit(1);
  });
}
