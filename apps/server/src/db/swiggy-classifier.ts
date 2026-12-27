import type { Allergen, VegType } from "@twiggy/shared";

/**
 * Streaming-friendly RFC-4180 CSV parser that handles quoted fields containing newlines and escaped quotes.
 */
export function parseCsvRecords(content: string): string[][] {
  const records: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < content.length; i++) {
    const ch = content[i];
    if (inQuotes) {
      if (ch === '"') {
        if (content[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ",") {
        row.push(field);
        field = "";
      } else if (ch === "\r") {
        // ignore CR, handle LF
      } else if (ch === "\n") {
        row.push(field);
        if (row.length > 1 || (row.length === 1 && row[0].trim() !== "")) {
          records.push(row);
        }
        row = [];
        field = "";
      } else {
        field += ch;
      }
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.length > 1 || (row.length === 1 && row[0].trim() !== "")) {
      records.push(row);
    }
  }
  return records;
}

const NONVEG_RE =
  /\b(?:chicken|mutton|lamb|goat|keema|kheema|fish|prawn|prawns|shrimp|crab|lobster|seafood|salmon|tuna|pomfret|surmai|rohu|hilsa|meat|bacon|ham|pork|beef|pepperoni|salami|sausage|turkey|duck|non[\s_-]*veg|murgh|gosht|murg|tangdi|seekh|reshmi|wings|nuggets)\b/i;

const EGG_RE = /\b(?:egg|eggs|omelette|omelet|bhurji|anda|eggless\s+no)\b/i;
const EGGLESS_RE = /\begg[\s-]*less\b|\bwithout\s+egg\b/i;

export function classifyVegType(dishName: string, category: string): VegType {
  const combined = `${dishName} ${category}`.toLowerCase();
  if (NONVEG_RE.test(combined)) return "nonveg";
  if (!EGGLESS_RE.test(combined) && EGG_RE.test(combined)) return "egg";
  return "veg";
}

export function classifyJainFriendly(dishName: string, category: string, vegType: VegType): boolean {
  if (vegType !== "veg") return false;
  const combined = `${dishName} ${category}`.toLowerCase();
  if (/\bjain\b/i.test(combined)) return true;
  // Exclude onion/garlic/potato/root-veg items for conservative Jain classification
  if (/\b(?:garlic|onion|pyaz|pyaaz|aloo|potato|ginger|adrak|lasoon|lehsun|schezwan|manchurian)\b/i.test(combined)) {
    return false;
  }
  if (/\b(?:sweet|sweets|dessert|ice\s*cream|milk|shake|lassi|coffee|tea|juice|bath|kesari|halwa|gulab\s*jamun|rasmalai|laddu|barfi|peda|kheer|cake|brownie|waffle)\b/i.test(combined)) {
    return true;
  }
  return false;
}

export function classifyAllergens(dishName: string, category: string, vegType: VegType): Allergen[] {
  const combined = `${dishName} ${category}`.toLowerCase();
  const allergens = new Set<Allergen>();

  if (vegType === "egg") allergens.add("egg");

  if (
    /\b(?:paneer|panneer|panner|cheese|cheesy|butter|ghee|milk|cream|creamy|malai|makhani|makhni|curd|dahi|raitha|raita|lassi|kheer|kulfi|ice\s*cream|gelato|shake|milkshake|khoya|mawa|rasmalai|gulab\s*jamun|peda|barfi|chocolate|choc|mocha|latte|cappuccino|brownie|tiramisu|pizza|alfredo|white\s*sauce|mayo|mayonnaise|yogurt|yoghurt)\b/i.test(
      combined,
    )
  ) {
    allergens.add("dairy");
  }

  if (
    /\b(?:naan|roti|kulcha|paratha|parotta|chapati|phulka|bhatura|poori|puri|bread|toast|bun|burger|pizza|pasta|spaghetti|penne|macaroni|noodles|chowmein|hakka|momos|momo|dumpling|sandwich|wrap|roll|frankie|shawarma|samosa|kachori|puff|pastry|cake|brownie|waffle|pancake|donut|doughnut|cookie|biscuit|rusk|croissant|upma|rava|suji|sooji|halwa|jalebi|bhature)\b/i.test(
      combined,
    )
  ) {
    allergens.add("gluten");
  }

  if (
    /\b(?:kaju|cashew|almond|badam|pista|pistachio|walnut|hazelnut|pecan|nut|nuts|nutella|ferrero|dry\s*fruit|badam\s*milk)\b/i.test(
      combined,
    )
  ) {
    allergens.add("tree_nut");
  }

  if (/\b(?:peanut|peanuts|groundnut|singdana|chikki)\b/i.test(combined)) {
    allergens.add("peanut");
  }

  if (/\b(?:soy|soya|tofu|manchurian|chilli|chili|schezwan|szechuan|fried\s*rice|hakka|chowmein|teriyaki|soyabean)\b/i.test(combined)) {
    allergens.add("soy");
  }

  if (/\b(?:prawn|prawns|shrimp|crab|lobster|shellfish)\b/i.test(combined)) {
    allergens.add("shellfish");
  }

  return [...allergens].sort();
}

export function classifySpiceLevel(dishName: string, category: string): number {
  const combined = `${dishName} ${category}`.toLowerCase();
  if (
    /\b(?:ice\s*cream|dessert|sweet|sweets|cake|pastry|brownie|waffle|shake|milkshake|juice|coffee|tea|latte|lassi|kesari|halwa|jamun|rasmalai|laddu|barfi|kheer|chocolate|vanilla|strawberry|mango|fruit|mocktail|soda|cola|water)\b/i.test(
      combined,
    )
  ) {
    return 0;
  }
  if (/\b(?:vindaloo|kolhapuri|gunpowder|fiery|extra\s*spicy|ghost\s*pepper|madras\s*hot|mirchi|bhoot)\b/i.test(combined)) {
    return 5;
  }
  if (/\b(?:schezwan|szechuan|chettinad|andhra|pepper|chilli|chili|peri\s*peri|hot|spicy|kadai|kadhai|tikka|tandoori|hyderabadi|dragon|65|manchurian)\b/i.test(combined)) {
    return 4;
  }
  if (/\b(?:masala|curry|biryani|bhuna|rogan|kebab|kabab|tadka|chole|bhurji|kofta|fry|roast|gravy|roll|shawarma|burger|pizza)\b/i.test(combined)) {
    return 3;
  }
  if (/\b(?:butter|malai|makhani|korma|dal|rice|pulao|dosa|idli|vada|upma|pongal|khichdi|sandwich|pasta|soup)\b/i.test(combined)) {
    return 2;
  }
  return 1;
}

export function normalizeSwiggyCuisine(category: string, dishName: string): string {
  const combined = `${category} ${dishName}`.toLowerCase();
  if (/\b(?:biryani|dum|hyderabadi|lucknowi)\b/i.test(combined)) return "Biryani";
  if (/\b(?:dosa|idli|vada|uttapam|pongal|sambar|south\s*indian|udupi|chettinad|appam)\b/i.test(combined)) {
    return "South Indian";
  }
  if (/\b(?:chinese|manchurian|hakka|noodles|momos|momo|schezwan|fried\s*rice|chilli\s*paneer|chilli\s*chicken)\b/i.test(combined)) {
    return "Chinese";
  }
  if (/\b(?:dessert|sweet|sweets|ice\s*cream|cake|pastry|brownie|waffle|bakery|mithai|gulab\s*jamun|rasmalai|kulfi)\b/i.test(combined)) {
    return "Desserts";
  }
  if (/\b(?:chaat|pani\s*puri|bhel|sev\s*puri|samosa|kachori|vada\s*pav|pav\s*bhaji|street|snack|snacks|roll|frankie)\b/i.test(combined)) {
    return "Street Food";
  }
  if (/\b(?:salad|healthy|bowl|oats|smoothie|protein|keto|juice)\b/i.test(combined)) return "Healthy";
  if (/\b(?:fish|prawn|crab|seafood|coastal|surmai|pomfret)\b/i.test(combined)) return "Seafood";
  if (/\b(?:burger|pizza|pasta|sandwich|fries|cafe|coffee|continental|italian|mexican|fast\s*food)\b/i.test(combined)) {
    return "Fast Food";
  }
  return "North Indian";
}
