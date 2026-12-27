import fs from "node:fs";
import path from "node:path";
import { env, REPO_ROOT } from "../env.js";
import { parseCsvRecords } from "../db/swiggy-classifier.js";

const STOP = new Set([
  "with", "and", "the", "for", "style", "recipe", "special", "combo", "large", "small",
  "mini", "regular", "served", "serves", "grams", "boneless", "piece", "pieces",
]);

export interface FoodMatch {
  title: string;
  ingredients: string[];
  ingredientsVerified: boolean;
  imageUrl: string | null;
}

interface IndexedFood {
  title: string;
  tokens: string[];
  ingredients: string[];
  imageFile: string | null;
  remoteImageUrl?: string | null;
}

let cache: IndexedFood[] | null = null;
let imageFiles: Array<{ path: string; tokens: string[] }> | null = null;
const foodLookupCache = new Map<string, FoodMatch | null>();
const avoidanceCache = new Map<string, string[] | null>();

function cacheFoodLookup(key: string, match: FoodMatch | null): FoodMatch | null {
  if (!foodLookupCache.has(key) && foodLookupCache.size >= 2048) {
    const oldestKey = foodLookupCache.keys().next().value;
    if (oldestKey !== undefined) foodLookupCache.delete(oldestKey);
  }
  foodLookupCache.set(key, match);
  return match;
}

function cacheAvoidanceResult(key: string, labels: string[] | null): string[] | null {
  if (!avoidanceCache.has(key) && avoidanceCache.size >= 4096) {
    const oldestKey = avoidanceCache.keys().next().value;
    if (oldestKey !== undefined) avoidanceCache.delete(oldestKey);
  }
  avoidanceCache.set(key, labels);
  return labels;
}

function normalizeFoodKey(dishName: string): string {
  return dishName.toLowerCase().replace(/[_\s]+/g, " ").trim();
}

export function foodImageDir(): string {
  return path.join(REPO_ROOT, "data", "Indian_Food_cuisine_img", "Indian_Food_cuisine_img");
}

export function foodClassificationImageDir(): string {
  return path.join(REPO_ROOT, "data", "Indian_Food_cuisine_img", "Food Classification dataset");
}

export function getImageFoodCategories(): string[] {
  const directory = foodClassificationImageDir();
  if (!fs.existsSync(directory)) return [];

  return fs
    .readdirSync(directory, { withFileTypes: true })
    .filter((entry) => {
      if (!entry.isDirectory()) return false;
      return fs
        .readdirSync(path.join(directory, entry.name))
        .some((file) => /\.(jpe?g|png|webp)$/i.test(file));
    })
    .map((entry) => entry.name);
}

export function imagePublicUrl(imagePath: string): string {
  return `http://localhost:${env.PORT}${imagePath}`;
}

export function tokenizeFood(text: string): string[] {
  return [
    ...new Set(
      text
        .toLowerCase()
        .replace(/[^a-z\s]/g, " ")
        .split(/\s+/)
        .filter((t) => t.length >= 3 && !STOP.has(t)),
    ),
  ];
}

export {
  classifyFoodType,
  getRequestedFoodTypes,
  isSnackOrDessert,
  wantsSnackOrDessert,
} from "../services/food-types.js";
export type { FoodType } from "../services/food-types.js";

export function bannedIngredientsFromText(text: string): string[] {
  const lower = text.toLowerCase();
  const found: string[] = [];
  const rules: Array<{ name: string; pattern: RegExp }> = [
    {
      name: "peanut",
      pattern:
        /\b(?:no|without|avoid|free\s*of|allergic\s*to|allergy\s*(?:to)?|bina|don'?t\s+want|do\s+not\s+want)\s+(?:any\s+)?(?:peanuts?|pinuts?|penuts?|groundnuts?)\b|\b(?:peanut|pinut|penut|groundnut)[\s-]*free\b/i,
    },
    {
      name: "onion",
      pattern:
        /\b(?:no|without|avoid|don'?t\s+want|do\s+not\s+want|not\s+want|i\s+don'?t\s+want)\s+(?:any\s+)?onions?\b|\bonion[\s-]*free\b|\bno\s+onions?\b/i,
    },
    {
      name: "garlic",
      pattern:
        /\b(?:no|without|avoid|don'?t\s+want|do\s+not\s+want)\s+(?:any\s+)?garlic\b|\bgarlic[\s-]*free\b|\bno\s+garlic\b/i,
    },
    {
      name: "potato",
      pattern: /\b(?:no|without|avoid|don'?t\s+want|do\s+not\s+want)\s+(?:any\s+)?potatoes?\b|\bno\s+potatoes?\b/i,
    },
    {
      name: "cashew",
      pattern: /\b(?:no|without|avoid|don'?t\s+want|do\s+not\s+want)\s+(?:any\s+)?(?:cashews?|kaju)\b/i,
    },
    {
      name: "dairy",
      pattern: /\b(?:no|without|avoid|allergic\s*to|bina)\s+(?:any\s+)?(?:dairy|milk|lactose|cheese|butter|ghee|cream)\b|\b(?:dairy|milk|lactose)[\s-]*free\b/i,
    },
    {
      name: "gluten",
      pattern: /\b(?:no|without|avoid|allergic\s*to|bina)\s+(?:any\s+)?(?:gluten|wheat)\b|\b(?:gluten|wheat)[\s-]*free\b/i,
    },
    {
      name: "soy",
      pattern: /\b(?:no|without|avoid|allergic\s*to|bina)\s+(?:any\s+)?(?:soy|soya|tofu)\b|\b(?:soy|soya)[\s-]*free\b/i,
    },
    {
      name: "egg",
      pattern: /\b(?:no|without|avoid|allergic\s*to|bina)\s+(?:any\s+)?eggs?\b|\begg[\s-]*free\b/i,
    },
    {
      name: "shellfish",
      pattern: /\b(?:no|without|avoid|allergic\s*to|bina)\s+(?:any\s+)?(?:shell[\s_]*fish|prawns?|shrimp|crab|lobster)\b/i,
    },
  ];
  for (const rule of rules) {
    if (rule.pattern.test(lower)) found.push(rule.name);
  }
  return found;
}

function splitIngredientBlob(raw: string): string[] {
  const quoted = [...raw.matchAll(/'([^']+)'|"([^"]+)"/g)].map((m) => m[1] || m[2]);
  const parts = (quoted.length > 0 ? quoted : raw.split(/[|,]/)).map((p) =>
    p
      .replace(/\[[^\]]*\]/g, " ")
      .replace(/\b\d+(?:\/\d+)?(?:\.\d+)?\b/g, " ")
      .replace(/\b(?:cup|cups|tbsp|tsp|ml|gram|grams|kg|pinch|to taste)\b/gi, " ")
      .replace(/[^a-zA-Z\s]/g, " ")
      .replace(/\s+/g, " ")
      .trim(),
  );
  const cleaned = [...new Set(parts.filter((p) => p.length > 1 && p.length < 70))];
  return cleaned.slice(0, 40);
}

function loadImages(): Array<{ path: string; tokens: string[] }> {
  if (imageFiles) return imageFiles;
  const images: Array<{ path: string; tokens: string[] }> = [];
  const recipeImageDir = foodImageDir();
  if (fs.existsSync(recipeImageDir)) {
    for (const file of fs.readdirSync(recipeImageDir).filter((f) => /\.(jpe?g|png|webp)$/i.test(f))) {
      images.push({
        path: `/food-images/${encodeURIComponent(file)}`,
        tokens: tokenizeFood(file.replace(/\.[^.]+$/, "").replace(/_/g, " ")),
      });
    }
  }

  const classificationDir = foodClassificationImageDir();
  if (fs.existsSync(classificationDir)) {
    for (const category of fs.readdirSync(classificationDir, { withFileTypes: true })) {
      if (!category.isDirectory()) continue;
      const firstImage = fs
        .readdirSync(path.join(classificationDir, category.name))
        .filter((file) => /\.(jpe?g|png|webp)$/i.test(file))
        .sort((a, b) => a.localeCompare(b))[0];
      if (!firstImage) continue;
      images.push({
        path: `/food-classification-images/${encodeURIComponent(category.name)}/${encodeURIComponent(firstImage)}`,
        tokens: tokenizeFood(category.name.replace(/_/g, " ")),
      });
    }
  }

  imageFiles = images;
  return imageFiles;
}

function pushFood(
  bucket: Map<string, IndexedFood>,
  title: string,
  ingredients: string[],
  imageFile: string | null,
  remoteImageUrl?: string | null,
) {
  const key = title.toLowerCase().replace(/\s+/g, " ").trim();
  if (!key || key.length < 3) return;
  const existing = bucket.get(key);
  if (existing) {
    if (ingredients.length > existing.ingredients.length) existing.ingredients = ingredients;
    if (!existing.imageFile && imageFile) existing.imageFile = imageFile;
    if (!existing.remoteImageUrl && remoteImageUrl) existing.remoteImageUrl = remoteImageUrl;
    return;
  }
  bucket.set(key, {
    title: title.trim(),
    tokens: tokenizeFood(title),
    ingredients,
    imageFile,
    remoteImageUrl: remoteImageUrl ?? null,
  });
}

export function ensureFoodKnowledge(): IndexedFood[] {
  if (cache) return cache;
  const bucket = new Map<string, IndexedFood>();
  const add = (title: string, ingredients: string[], remoteImageUrl?: string | null) => {
    pushFood(bucket, title, ingredients, null, remoteImageUrl);
  };

  const ndtv = path.join(REPO_ROOT, "data", "INDIAN FOOD RECIPE.csv");
  if (fs.existsSync(ndtv)) {
    const rows = parseCsvRecords(fs.readFileSync(ndtv, "utf8"));
    const header = rows[0]?.map((h) => h.trim().toLowerCase()) ?? [];
    const iTitle = header.indexOf("recipe title");
    const iIng = header.indexOf("ingredients");
    for (const row of rows.slice(1)) {
      add(row[iTitle] ?? "", splitIngredientBlob(row[iIng] ?? ""));
    }
  }

  const nutrition = path.join(REPO_ROOT, "data", "Indian_Food_Ingredients_Nutrition_CookingMethods.csv");
  if (fs.existsSync(nutrition)) {
    const rows = parseCsvRecords(fs.readFileSync(nutrition, "utf8"));
    const header = rows[0]?.map((h) => h.trim().toLowerCase()) ?? [];
    const iName = header.findIndex((h) => h === "final_food_name");
    const iIng = header.findIndex((h) => h.includes("cleaned-ingredients") || h.includes("translatedingredients"));
    for (const row of rows.slice(1)) {
      add(row[iName] ?? "", splitIngredientBlob(row[iIng] ?? ""));
    }
  }

  const archana = path.join(REPO_ROOT, "data", "food_recipes.csv");
  if (fs.existsSync(archana)) {
    const rows = parseCsvRecords(fs.readFileSync(archana, "utf8"));
    const header = rows[0]?.map((h) => h.trim().toLowerCase()) ?? [];
    const iTitle = header.indexOf("recipe_title");
    const iIng = header.indexOf("ingredients");
    for (const row of rows.slice(1)) {
      add(row[iTitle] ?? "", splitIngredientBlob(row[iIng] ?? ""));
    }
  }

  const ifood = path.join(REPO_ROOT, "data", "Ifood_new.csv");
  if (fs.existsSync(ifood)) {
    const rows = parseCsvRecords(fs.readFileSync(ifood, "utf8"));
    const header = rows[0]?.map((h) => h.replace(/^\uFEFF/, "").trim().toLowerCase()) ?? [];
    const iName = header.indexOf("name");
    const iIng = header.indexOf("ingredients");
    const iImg = header.indexOf("img_url");
    for (const row of rows.slice(1)) {
      const imgUrl = (row[iImg] ?? "").trim();
      add(row[iName] ?? "", splitIngredientBlob(row[iIng] ?? ""), imgUrl.startsWith("http") ? imgUrl : null);
    }
  }

  const indianFood = path.join(REPO_ROOT, "data", "indian_food.csv");
  if (fs.existsSync(indianFood)) {
    const rows = parseCsvRecords(fs.readFileSync(indianFood, "utf8"));
    const header = rows[0]?.map((h) => h.replace(/^\uFEFF/, "").trim().toLowerCase()) ?? [];
    const iName = header.indexOf("name");
    const iIng = header.indexOf("ingredients");
    for (const row of rows.slice(1)) {
      add(row[iName] ?? "", splitIngredientBlob(row[iIng] ?? ""));
    }
  }

  const cuisineDataset = path.join(REPO_ROOT, "data", "Indain_Food_Cuisine_Dataset.csv");
  if (fs.existsSync(cuisineDataset)) {
    const rows = parseCsvRecords(fs.readFileSync(cuisineDataset, "utf8"));
    const header = rows[0]?.map((h) => h.trim().toLowerCase()) ?? [];
    const iName = header.indexOf("name_of_dish");
    const iIng = header.indexOf("ingredients_of_dish");
    for (const row of rows.slice(1)) {
      add(row[iName] ?? "", splitIngredientBlob(row[iIng] ?? ""));
    }
  }

  cache = [...bucket.values()];
  console.log(`[train] food knowledge: ${cache.length} recipes, ${loadImages().length} cuisine images`);
  return cache;
}

export function getFoodKnowledgeStats(): { recipes: number; images: number } {
  return { recipes: ensureFoodKnowledge().length, images: loadImages().length };
}

function scoreTokens(query: string[], tokens: string[]): number {
  if (query.length === 0 || tokens.length === 0) return 0;
  let score = 0;
  for (const t of query) if (tokens.includes(t)) score += 1;
  return score;
}

const IMAGE_ONLY_INGREDIENTS = new Map<string, string[]>([
  ["burger", ["bun", "vegetable or meat patty", "lettuce", "tomato", "sauce"]],
  ["donut", ["flour", "sugar", "milk", "egg", "butter", "yeast"]],
  ["hot dog", ["sausage", "hot dog bun", "mustard or ketchup"]],
  ["ice cream", ["milk", "cream", "sugar", "flavoring"]],
  ["kaathi rolls", ["flatbread", "vegetable or meat filling", "spices"]],
  ["paani puri", ["crisp puri", "potato", "chickpeas", "tamarind chutney", "spices"]],
  ["sushi", ["seasoned rice", "seaweed", "fish or vegetables"]],
  ["taco", ["tortilla", "meat or vegetable filling", "toppings"]],
  ["taquito", ["tortilla", "beef or chicken"]],
]);

const ALLERGEN_INGREDIENTS: Record<string, string[]> = {
  peanut: ["peanuts?", "groundnuts?", "singdana"],
  tree_nut: ["almonds?", "cashews?", "kaju", "walnuts?", "pistachios?", "pecans?", "hazelnuts?"],
  dairy: ["milk", "cream", "butter", "cheese", "paneer", "curd", "yogurt", "yoghurt", "ghee", "lactose"],
  gluten: ["gluten", "wheat", "flour", "bread", "roti", "naan", "maida", "tortilla", "semolina", "sooji"],
  soy: ["soy", "soya", "soybeans?", "tofu"],
  egg: ["eggs?"],
  shellfish: ["shellfish", "shrimps?", "prawns?", "crabs?", "lobsters?"],
};

const ALLERGEN_LABELS: Record<string, string> = {
  peanut: "peanut",
  tree_nut: "tree nuts",
  dairy: "dairy",
  gluten: "gluten",
  soy: "soy",
  egg: "egg",
  shellfish: "shellfish",
};

function ingredientMatchesAvoidance(ingredients: string[], avoidance: string): boolean {
  const aliases = ALLERGEN_INGREDIENTS[avoidance];
  const terms = aliases ?? [avoidance];
  return terms.some((term) => {
    const pattern = aliases
      ? new RegExp(`\\b(?:${term})\\b`, "i")
      : new RegExp(
          `\\b${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}s?\\b`,
          "i",
        );
    return ingredients.some((ingredient) => pattern.test(ingredient));
  });
}

export function verifiedAvoidanceLabels(dishName: string, avoided: string[]): string[] | null {
  if (avoided.length === 0) return [];
  const key = `${normalizeFoodKey(dishName)}|${[...new Set(avoided)].sort().join(",")}`;
  if (avoidanceCache.has(key)) return avoidanceCache.get(key) ?? null;
  if (avoided.some((item) => ingredientMatchesAvoidance([dishName], item))) {
    return cacheAvoidanceResult(key, null);
  }
  const match = lookupFood(dishName);
  if (!match?.ingredientsVerified || match.ingredients.length === 0) {
    return cacheAvoidanceResult(key, null);
  }
  if (avoided.some((item) => ingredientMatchesAvoidance(match.ingredients, item))) {
    return cacheAvoidanceResult(key, null);
  }
  return cacheAvoidanceResult(
    key,
    [...new Set(avoided.map((item) => ALLERGEN_LABELS[item] ?? item.replace(/_/g, " ")))],
  );
}

export function formatIngredientAvoidanceNote(dishName: string, avoided: string[]): string {
  const labels = verifiedAvoidanceLabels(dishName, avoided);
  return labels && labels.length > 0 ? `no ${labels.join(", ")} listed in recipe data` : "";
}

export function lookupFood(dishName: string): FoodMatch | null {
  const key = normalizeFoodKey(dishName);
  if (foodLookupCache.has(key)) return foodLookupCache.get(key) ?? null;

  const foods = ensureFoodKnowledge();
  const query = tokenizeFood(dishName);
  if (query.length === 0) return cacheFoodLookup(key, null);
  let best: IndexedFood | null = null;
  let bestScore = 0;
  for (const food of foods) {
    const score = scoreTokens(query, food.tokens);
    if (score > bestScore) {
      best = food;
      bestScore = score;
    }
  }
  const minimumScore = Math.min(2, query.length);
  const recipe = best && bestScore >= minimumScore ? best : null;
  const images = loadImages();
  let imageFile = recipe?.imageFile ?? null;
  if (!imageFile) {
    let imgScore = 0;
    for (const img of images) {
      const score = scoreTokens(query, img.tokens);
      if (score > imgScore) {
        imgScore = score;
        imageFile = img.path;
      }
    }
    if (imgScore < Math.min(2, query.length)) imageFile = null;
  }
  const imageCategoryIngredients = IMAGE_ONLY_INGREDIENTS.get(key);
  if (!recipe) {
    if (!imageFile) return cacheFoodLookup(key, null);
    return cacheFoodLookup(key, {
      title: dishName,
      ingredients: imageCategoryIngredients ?? [],
      ingredientsVerified: false,
      imageUrl: imagePublicUrl(imageFile),
    });
  }
  const recipeTokens = tokenizeFood(recipe.title);
  return cacheFoodLookup(key, {
    title: imageCategoryIngredients ? dishName : recipe.title,
    ingredients: imageCategoryIngredients ?? recipe.ingredients,
    ingredientsVerified:
      !imageCategoryIngredients &&
      recipe.ingredients.length > 0 &&
      recipeTokens.every((token) => query.includes(token)),
    imageUrl: imageFile ? imagePublicUrl(imageFile) : recipe.remoteImageUrl ?? null,
  });
}

export function usesBannedIngredient(dishName: string, banned: string[]): boolean {
  if (banned.length === 0) return false;
  const match = lookupFood(dishName);
  const hay = `${dishName} ${(match?.ingredients ?? []).join(" ")}`.toLowerCase();
  return banned.some((b) => hay.includes(b));
}

/** When the user asked to avoid an ingredient, only keep dishes whose recipe does not list it. */
export function violatesAvoidance(dishName: string, banned: string[]): boolean {
  return verifiedAvoidanceLabels(dishName, banned) === null;
}

export function formatFoodFacts(dishName: string): string {
  const match = lookupFood(dishName);
  if (!match) return "";
  const lines: string[] = [];
  if (match.imageUrl) lines.push(`![${dishName}](${match.imageUrl})`);
  if (match.ingredients.length > 0) {
    lines.push(`All Ingredients (${match.ingredients.length}): ${match.ingredients.join(", ")}`);
  }
  return lines.join("\n");
}
