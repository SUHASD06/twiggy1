import { ALLERGENS, CITIES, DIETS, type Allergen, type City, type Diet } from "./constants.js";
import { TwiggyError } from "./errors.js";

const ALLERGEN_ALIASES: Record<string, Allergen> = {
  gluten: "gluten",
  wheat: "gluten",
  barley: "gluten",
  rye: "gluten",
  bread: "gluten",
  tree_nut: "tree_nut",
  treenut: "tree_nut",
  tree_nuts: "tree_nut",
  treenuts: "tree_nut",
  nuts: "tree_nut",
  nut: "tree_nut",
  almond: "tree_nut",
  almonds: "tree_nut",
  cashew: "tree_nut",
  cashews: "tree_nut",
  walnut: "tree_nut",
  walnuts: "tree_nut",
  pistachio: "tree_nut",
  pistachios: "tree_nut",
  peanut: "peanut",
  peanuts: "peanut",
  groundnut: "peanut",
  groundnuts: "peanut",
  soy: "soy",
  soya: "soy",
  soybean: "soy",
  soybeans: "soy",
  tofu: "soy",
  dairy: "dairy",
  milk: "dairy",
  lactose: "dairy",
  cheese: "dairy",
  butter: "dairy",
  ghee: "dairy",
  cream: "dairy",
  paneer: "dairy",
  egg: "egg",
  eggs: "egg",
  shellfish: "shellfish",
  shell_fish: "shellfish",
  prawn: "shellfish",
  prawns: "shellfish",
  shrimp: "shellfish",
  crab: "shellfish",
  lobster: "shellfish",
  seafood: "shellfish",
};

const DIET_ALIASES: Record<string, Diet> = {
  veg: "veg",
  vegetarian: "veg",
  veggie: "veg",
  jain: "jain",
  "jain-friendly": "jain",
  jain_friendly: "jain",
  eggetarian: "eggetarian",
  egg: "eggetarian",
  nonveg: "nonveg",
  "non-veg": "nonveg",
  non_veg: "nonveg",
  "non vegetarian": "nonveg",
  all: "nonveg",
};

const CITY_LOOKUP: Record<string, City> = {
  bengaluru: "Bengaluru",
  bangalore: "Bengaluru",
  blr: "Bengaluru",
  mumbai: "Mumbai",
  bombay: "Mumbai",
  delhi: "Delhi",
  "new delhi": "Delhi",
  ncr: "Delhi",
  hyderabad: "Hyderabad",
  hyd: "Hyderabad",
  pune: "Pune",
  chennai: "Chennai",
  madras: "Chennai",
};

export function normalizeAllergen(raw: string): Allergen {
  const key = raw
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  const mapped = ALLERGEN_ALIASES[key];
  if (!mapped) {
    throw new TwiggyError(
      "INVALID_ALLERGEN",
      `Unknown allergen "${raw}". Supported allergens: ${ALLERGENS.join(", ")}.`,
      400,
      { raw, supported: [...ALLERGENS] },
    );
  }
  return mapped;
}

export function normalizeAllergens(rawList: string[] | undefined | null): Allergen[] {
  if (!rawList || rawList.length === 0) return [];
  const seen = new Set<Allergen>();
  for (const raw of rawList) {
    if (!raw || !raw.trim()) continue;
    seen.add(normalizeAllergen(raw));
  }
  return [...seen].sort();
}

export function normalizeDiet(raw: string | undefined | null): Diet {
  if (!raw || !raw.trim()) return "nonveg";
  const key = raw.trim().toLowerCase();
  const mapped = DIET_ALIASES[key];
  if (!mapped) {
    throw new TwiggyError(
      "VALIDATION_ERROR",
      `Unknown diet "${raw}". Supported diets: ${DIETS.join(", ")}.`,
      400,
      { raw, supported: [...DIETS] },
    );
  }
  return mapped;
}

export function normalizeCity(raw: string): City {
  const key = raw.trim().toLowerCase();
  const mapped = CITY_LOOKUP[key];
  if (!mapped) {
    throw new TwiggyError(
      "INVALID_CITY",
      `Unknown city "${raw}". Supported cities: ${CITIES.join(", ")}.`,
      400,
      { raw, supported: [...CITIES] },
    );
  }
  return mapped;
}

export function mergeAllergens(base: readonly string[], additions: readonly string[]): Allergen[] {
  const merged = new Set<Allergen>();
  for (const a of base) merged.add(normalizeAllergen(a));
  for (const a of additions) merged.add(normalizeAllergen(a));
  return [...merged].sort();
}

