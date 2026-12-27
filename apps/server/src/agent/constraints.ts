import { ALLERGENS, type Allergen } from "@twiggy/shared";

export interface ExtractedConstraints {
  extraAllergens: Allergen[];
  maxTotal: number | null;
  maxEta: number | null;
  minSpice: number | null;
  maxSpice: number | null;
  wantVeg: boolean;
  wantNonVeg: boolean;
  wantEggOnly: boolean;
  wantJain: boolean;
  wantLessSpicy: boolean;
  wantMoreSpicy: boolean;
  isConfirmation: boolean;
  isCancellation: boolean;
  isHighValueAck: boolean;
}

const ALLERGEN_PATTERNS: Array<{ allergen: Allergen; pattern: RegExp }> = [
  {
    allergen: "peanut",
    pattern:
      /\b(?:no|without|avoid|do\s*not\s*have|don't\s*have|free\s*of|allergic\s*to|allergy\s*(?:to)?|bina)\s+(?:any\s+)?(?:peanuts?|pinuts?|groundnuts?)\b|\b(?:peanut|pinut|groundnut)[\s-]*free\b|\bno\s+(?:peanuts?|pinuts?|groundnuts?)\b/i,
  },
  {
    allergen: "tree_nut",
    pattern:
      /\b(?:no|without|avoid|free\s*of|allergic\s*to|allergy\s*(?:to)?|bina)\s+(?:any\s+)?(?:tree[\s_]*nuts?|nuts?|almonds?|cashews?|walnuts?|pistachios?)\b|\b(?:tree[\s_]*nut|nut)[\s-]*free\b/i,
  },
  {
    allergen: "dairy",
    pattern:
      /\b(?:no|without|avoid|free\s*of|allergic\s*to|allergy\s*(?:to)?|bina)\s+(?:any\s+)?(?:dairy|milk|lactose|cheese|butter|ghee|cream)\b|\b(?:dairy|milk|lactose)[\s-]*free\b/i,
  },
  {
    allergen: "gluten",
    pattern:
      /\b(?:no|without|avoid|free\s*of|allergic\s*to|allergy\s*(?:to)?|bina)\s+(?:any\s+)?(?:gluten|wheat)\b|\b(?:gluten|wheat)[\s-]*free\b/i,
  },
  {
    allergen: "soy",
    pattern:
      /\b(?:no|without|avoid|free\s*of|allergic\s*to|allergy\s*(?:to)?|bina)\s+(?:any\s+)?(?:soy|soya|soybean|tofu)\b|\b(?:soy|soya)[\s-]*free\b/i,
  },
  {
    allergen: "egg",
    pattern:
      /\b(?:no|without|avoid|free\s*of|allergic\s*to|allergy\s*(?:to)?|bina)\s+(?:any\s+)?eggs?\b|\begg[\s-]*free\b/i,
  },
  {
    allergen: "shellfish",
    pattern:
      /\b(?:no|without|avoid|free\s*of|allergic\s*to|allergy\s*(?:to)?|bina)\s+(?:any\s+)?(?:shell[\s_]*fish|prawns?|shrimp|crab|lobster)\b|\bshell[\s_]*fish[\s-]*free\b/i,
  },
];

export function extractConstraintsFromMessage(text: string): ExtractedConstraints {
  const lower = text.trim().toLowerCase();
  const extraAllergens = new Set<Allergen>();

  for (const { allergen, pattern } of ALLERGEN_PATTERNS) {
    if (pattern.test(lower)) {
      extraAllergens.add(allergen);
    }
  }

  // Max ETA FIRST: "in 30 minutes", "within 30min", "under 25 mins", "30 min mein", "come within 30m"
  let maxEta: number | null = null;
  const etaMatch =
    /(?:in|within|under|below|max|arrive\s+in|come\s+(?:in|within))\s*(\d{1,3})\s*(?:min|mins|minutes?|m)\b/i.exec(
      text,
    ) ??
    /\b(\d{1,3})\s*(?:min|mins|minutes?)\s*(?:mein|me|or\s*less|max)?\b/i.exec(text);
  if (etaMatch) {
    const val = Number(etaMatch[1]);
    if (Number.isFinite(val) && val >= 5 && val <= 180) {
      maxEta = val;
    }
  }

  // Request budget: strip time/distance expressions first so "within 30min under 300" ALWAYS extracts 300!
  const textWithoutUnits = text.replace(
    /\b(?:in|within|under|below|max)?\s*\d{1,3}\s*(?:min|mins|minutes?|hr|hrs|hours?|km)\b/gi,
    " ",
  );

  let maxTotal: number | null = null;
  const budgetMatch =
    /(?:under|below|within|max|maximum|less\s*than|upto|up\s*to|budget(?:\s*(?:of|is))?)\s*(?:₹|rs\.?|inr)?\s*(\d{2,5})\b/i.exec(
      textWithoutUnits,
    ) ??
    /(?:₹|rs\.?|inr)\s*(\d{2,5})\b/i.exec(textWithoutUnits) ??
    /\b(\d{2,5})\s*(?:ke\s*andar|se\s*kam|rupees?\s*(?:max|or\s*less)?)\b/i.exec(textWithoutUnits);
  if (budgetMatch) {
    const val = Number(budgetMatch[1]);
    if (Number.isFinite(val) && val >= 50 && val <= 50000) {
      maxTotal = val;
    }
  }

  const wantLessSpicy =
    /\b(?:less\s*spicy|not\s*spicy|mild(?:er)?|kam\s*teekha|thoda\s*mild|no\s*spice|low\s*spice)\b/i.test(
      lower,
    );
  const wantMoreSpicy =
    /\b(?:more\s*spicy|spicier|extra\s*spicy|very\s*spicy|zyada\s*teekha)\b/i.test(lower);
  const wantSpicy = !wantLessSpicy && /\b(?:spicy|teekha|mirchi|hot)\b/i.test(lower);

  const minSpice = wantMoreSpicy ? 4 : wantSpicy ? 3 : null;
  const maxSpice = wantLessSpicy ? 2 : /\blight\b/i.test(lower) ? 2 : null;

  // CRITICAL: Strip all "non-veg" / "non veg" / "non_veg" / "non-vegetarian" phrases
  // BEFORE checking for "veg" so `\bveg\b` can NEVER falsely match inside "non-veg"!
  const nonVegPattern =
    /\bnon[\s_-]*veg(?:etarian)?\b|\bchicken\b|\bmutton\b|\bfish\b|\blamb\b|\bbeef\b|\bpork\b|\bmeat\b|\bprawns?\b|\bshrimp\b|\bcrab\b|\blobster\b|\bseafood\b/i;
  const negatedNonVegPattern =
    /\b(?:no|without|avoid|not)\s+non[\s_-]*veg(?:etarian)?\b/i;

  const explicitlyNegatesNonVeg = negatedNonVegPattern.test(lower);
  const wantNonVeg = !explicitlyNegatesNonVeg && nonVegPattern.test(lower);

  const lowerWithoutNonVeg = lower.replace(/\bnon[\s_-]*veg(?:etarian)?\b/gi, " ");
  const wantJain = /\bjain\b/i.test(lowerWithoutNonVeg);
  const wantVeg =
    !wantNonVeg &&
    (wantJain ||
      explicitlyNegatesNonVeg ||
      /\b(?:veg(?:etarian|etaria)?|veggie|shakahari|pure\s*veg)\b/i.test(lowerWithoutNonVeg));

  // Egg-only request (ignore "no egg" / "without egg" / "egg-free")
  const hasEggAllergenNegation = extraAllergens.has("egg");
  const wantEggOnly =
    !wantNonVeg &&
    !wantVeg &&
    !hasEggAllergenNegation &&
    /\b(?:only\s*egg|egg[\s_-]*only|eggetarian|egg\s+(?:fried\s+rice|curry|biryani|roll|bhurji|omelette))\b/i.test(
      lower,
    );

  const isNegative = /\b(?:no|don't|dont|do\s*not|cancel|stop|wait|change|never|nahi|mat)\b/i.test(
    lower,
  );
  // STRICT standalone confirmation match: messages like "ok give me veg" or
  // "sure show me biryani" MUST NEVER be treated as order confirmation!
  const cleanedConfirm = lower.replace(/[!.,?]+/g, "").replace(/\s+/g, " ").trim();
  const isConfirmation =
    !isNegative &&
    /^(?:yes|yeah|yep|yup|confirm|confirmed|go\s+ahead|place\s+(?:it|the\s+order|order|all\s+orders)|order\s+(?:it|now|kar\s+do)|haan|ha|haa|proceed|approve|ok(?:ay)?\s+(?:confirm|place\s+(?:it|the\s+order|order)|go\s+ahead|proceed)|yes\s+(?:please|confirm|place\s+(?:it|the\s+order|order)|go\s+ahead|proceed)|sure\s+(?:confirm|place\s+(?:it|the\s+order|order)|go\s+ahead|proceed))$/i.test(
      cleanedConfirm,
    );

  const isHighValueAck =
    isConfirmation &&
    /^(?:yes|confirm|confirmed|proceed|approve|ok(?:ay)?\s+confirm|yes\s+confirm|go\s+ahead|yes\s+go\s+ahead|yes\s+proceed)$/i.test(
      cleanedConfirm,
    );

  const isCancellation = /\bcancel\b/i.test(lower);

  return {
    extraAllergens: [...extraAllergens].filter((a): a is Allergen => ALLERGENS.includes(a)),
    maxTotal,
    maxEta,
    minSpice,
    maxSpice,
    wantVeg,
    wantNonVeg,
    wantEggOnly,
    wantJain,
    wantLessSpicy,
    wantMoreSpicy,
    isConfirmation,
    isCancellation,
    isHighValueAck,
  };
}

/** Questions about delivery time. "biryani in 30 min" is an order, not a question. */
export function isDeliveryTimeQuestion(text: string): boolean {
  const lower = text.trim().toLowerCase();
  const orderingWithLimit =
    /\b(?:order|add|get|want|give|suggest|biryani|pizza|burger|dosa|chicken)\b/i.test(lower) &&
    /\b(?:in|within|under)\s*\d{1,3}\s*(?:min|mins|minutes?)\b/i.test(lower);
  if (orderingWithLimit) return false;
  return (
    /\bhow\s+(?:much|long)\b[\s\S]{0,48}\b(?:time|long|take|arrive|delivery|eta)\b/i.test(lower) ||
    /\b(?:kitna|kitne)\s+(?:time|samay)\b/i.test(lower) ||
    /\bwhen\s+will\s+(?:it|this|the\s+order|food)\s+(?:arrive|come|reach|be\s+here)\b/i.test(lower) ||
    /\b(?:delivery|arrival)\s+time\b/i.test(lower) ||
    /\bwhat(?:'s| is)\s+the\s+eta\b/i.test(lower) ||
    /\btime\s+(?:it\s+)?(?:will|to)\s+take\b/i.test(lower)
  );
}

/** "add one more" means another quantity of the current cart item, not suggestion #1. */
export function isAddOneMore(text: string): boolean {
  const cleaned = text
    .trim()
    .toLowerCase()
    .replace(/[!.,?]+/g, "")
    .replace(/\s+/g, " ");
  return (
    /^(?:please\s+)?(?:add\s+)?(?:one|1|another)\s+more(?:\s+(?:of\s+)?(?:this|that|it|the\s+same|same))?(?:\s+please)?$/.test(
      cleaned,
    ) ||
    /^(?:please\s+)?add\s+another(?:\s+one)?(?:\s+please)?$/.test(cleaned) ||
    /^(?:one\s+more|another\s+one)(?:\s+please)?$/.test(cleaned)
  );
}
