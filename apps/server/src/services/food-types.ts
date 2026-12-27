import type { FoodType } from "@twiggy/shared";

export type { FoodType } from "@twiggy/shared";

const FOOD_TYPE_PATTERNS: Array<{ type: FoodType; pattern: RegExp }> = [
  {
    type: "dessert",
    pattern:
      /\b(?:desserts?|ice\s*creams?|gelato|kulfi|sundaes?|sorbets?|popsicles?|scoops?|tubs?|custards?|puddings?|mousses?|tarts?|pies?|fudge|truffles?|cakes?|cheesecakes?|cupcakes?|muffins?|donuts?|doughnuts?|brownies?|waffles?|cookies?|pastr(?:y|ies)|tiramisu|chocolates?|mithai|sweets?|gulab\s*jamun|dry\s*jamun|jamun|rasmalai|rasgulla|laddu|laddoo|barfi|halwa|jalebi|peda|payasam|kheer|rabri|phirni|shrikhand|basundi|modak|sandesh|mysore\s*pak|soan\s*papdi|falooda|chikki)\b/i,
  },
  {
    type: "snack",
    pattern:
      /\b(?:snacks?|street\s*food|chaat|kachori|samosas?|bhel|pani\s*puri|sev\s*puri|dahi\s*puri|papdi|vada\s*pav|pakoras?|pakodas?|bhajiya|namkeen|chips|fries|ompudi|starters?|appetizers?|finger\s*foods?|rolls?|kathi\s*rolls?|frankies?|dabeli|dhokla|muthia|momos?|cutlets?|tikkis?|puffs?)\b/i,
  },
  {
    type: "drink",
    pattern:
      /\b(?:drinks?|beverages?|juices?|shakes?|milkshakes?|thickshakes?|lassis?|coffees?|teas?|chai|sodas?|mocktails?|cold\s*drinks?|smoothies?|lemonades?)\b/i,
  },
  {
    type: "meal",
    pattern: /\b(?:meals?|main\s*(?:course|dish|food)|lunch|dinner|breakfast)\b/i,
  },
];

const FOOD_TYPE_NEGATION =
  /\b(?:no|not|without|avoid|skip|exclude(?:d|ing)?|don'?t|do\s+not|doesn'?t|does\s+not|not\s+interested\s+in|not\s+looking\s+for|rather\s+than|instead\s+of)\b/i;
const MAIN_DISH_PATTERN =
  /\b(?:biryani|tikka|curry|fried\s+rice|rice|dosa|idli|sambar|uttapam|upma|poha|paratha|roti|naan|kulcha|chapati|thali|pulao|khichdi|dal|pav\s+bhaji|burger|pizza|pasta|noodles?|wraps?|sandwich(?:es)?)\b/i;

function hasPositiveFoodTypeMention(text: string, pattern: RegExp): boolean {
  const normalized = text.toLowerCase();
  for (const match of normalized.matchAll(new RegExp(pattern.source, "gi"))) {
    const prefix = normalized.slice(Math.max(0, (match.index ?? 0) - 80), match.index);
    const clause = prefix.split(/[,;.!?]|\b(?:but|however|instead|rather)\b/i).at(-1) ?? "";
    const positiveContrast = clause.replace(/\bnot\s+(?:only|just)\b/gi, "");
    if (!FOOD_TYPE_NEGATION.test(positiveContrast)) return true;
  }
  return false;
}

export function classifyFoodType(name: string, restaurantCuisine = ""): FoodType {
  const matches = (type: FoodType, value: string) =>
    FOOD_TYPE_PATTERNS.find((item) => item.type === type)?.pattern.test(value) ?? false;

  if (matches("dessert", name)) return "dessert";
  if (matches("drink", name)) return "drink";
  if (MAIN_DISH_PATTERN.test(name)) return "meal";
  if (matches("snack", name)) return "snack";
  for (const { type, pattern } of FOOD_TYPE_PATTERNS) {
    if (pattern.test(restaurantCuisine)) return type;
  }
  return "meal";
}

export function getRequestedFoodTypes(text: string): FoodType[] {
  const requested = FOOD_TYPE_PATTERNS
    .filter(({ pattern }) => hasPositiveFoodTypeMention(text, pattern))
    .map(({ type }) => type);
  return requested.length > 0 ? requested : ["meal"];
}

export function isSnackOrDessert(name: string): boolean {
  return classifyFoodType(name) !== "meal";
}

export function wantsSnackOrDessert(text: string): boolean {
  return getRequestedFoodTypes(text).some((type) => type !== "meal");
}
