export const DIETS = ["veg", "jain", "eggetarian", "nonveg"] as const;
export type Diet = (typeof DIETS)[number];

export const VEG_TYPES = ["veg", "egg", "nonveg"] as const;
export type VegType = (typeof VEG_TYPES)[number];

export const ALLERGENS = [
  "gluten",
  "tree_nut",
  "peanut",
  "soy",
  "dairy",
  "egg",
  "shellfish",
] as const;
export type Allergen = (typeof ALLERGENS)[number];

export const CITIES = [
  "Bengaluru",
  "Mumbai",
  "Delhi",
  "Hyderabad",
  "Pune",
  "Chennai",
] as const;
export type City = (typeof CITIES)[number];

export const CITY_CENTERS: Record<City, { lat: number; lng: number; address: string }> = {
  Bengaluru: { lat: 12.96801, lng: 77.5871, address: "MG Road City Centre, Bengaluru" },
  Mumbai: { lat: 19.05897, lng: 72.87822, address: "Bandra Kurla Centre, Mumbai" },
  Delhi: { lat: 28.62248, lng: 77.21457, address: "Connaught Place Centre, Delhi" },
  Hyderabad: { lat: 17.38923, lng: 78.48036, address: "Hitech / Central Square, Hyderabad" },
  Pune: { lat: 18.51159, lng: 73.87447, address: "FC Road City Centre, Pune" },
  Chennai: { lat: 13.06893, lng: 80.27467, address: "T. Nagar City Centre, Chennai" },
};

export const ORDER_STATUSES = [
  "PLACED",
  "ACCEPTED",
  "PREPARING",
  "OUT_FOR_DELIVERY",
  "DELIVERED",
  "CANCELLED",
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const CANCELLABLE_STATUSES: readonly OrderStatus[] = ["PLACED", "ACCEPTED"];

export const HIGH_VALUE_THRESHOLD = 2000;
export const CONFIRMATION_TTL_MS = 5 * 60 * 1000; // 5 minutes
export const TRAVEL_SPEED_KMH = 20;
export const DEFAULT_PROFILE_BUDGET = 600;
export const MAX_AGENT_STEPS = 8;

