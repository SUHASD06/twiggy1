import { z } from "zod";
import { ALLERGENS, CITIES, DIETS, ORDER_STATUSES, VEG_TYPES } from "./constants.js";

export const DietSchema = z.enum(DIETS);
export const VegTypeSchema = z.enum(VEG_TYPES);
export const AllergenSchema = z.enum(ALLERGENS);
export const CitySchema = z.enum(CITIES);
export const OrderStatusSchema = z.enum(ORDER_STATUSES);
export const FoodTypeSchema = z.enum(["meal", "snack", "dessert", "drink"]);
export type FoodType = z.infer<typeof FoodTypeSchema>;

// Auth schemas
export const SignupSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6).max(128),
  name: z.string().min(1).max(80).optional(),
  diet: DietSchema.default("veg"),
  allergens: z.array(z.string()).default([]),
  budget: z.number().int().positive().max(50000).default(600),
  city: z.string().default("Bengaluru"),
  address: z.string().min(3).max(200).optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
});

export const LoginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

export const EvalTokenSchema = z.object({
  label: z.string().max(80).optional(),
  diet: z.string().default("veg"),
  allergens: z.array(z.string()).default([]),
  city: z.string().default("Bengaluru"),
  budget: z.number().int().positive().max(50000).optional(),
  address: z.string().min(3).max(200).optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
});

export const UserProfileSchema = z.object({
  id: z.string(),
  email: z.string(),
  name: z.string(),
  diet: DietSchema,
  allergens: z.array(AllergenSchema),
  budget: z.number(),
  city: z.string(),
  address: z.string(),
  lat: z.number(),
  lng: z.number(),
});

export type UserProfile = z.infer<typeof UserProfileSchema>;

// Structured models sent to clients & LLMs (NOTE: restaurant description is intentionally omitted!)
export const SafeDishSchema = z.object({
  id: z.string(),
  restaurant_id: z.string(),
  name: z.string(),
  veg_type: VegTypeSchema,
  jain_friendly: z.boolean(),
  spice_level: z.number().int().min(0).max(5),
  allergens: z.array(AllergenSchema),
  ingredient_check: z.string().optional(),
  price: z.number().int(),
  prep_minutes: z.number().int(),
  rating: z.number(),
});
export type SafeDish = z.infer<typeof SafeDishSchema>;

export const SafeRestaurantSchema = z.object({
  id: z.string(),
  name: z.string(),
  city: z.string(),
  cuisine: z.string(),
  lat: z.number(),
  lng: z.number(),
  rating: z.number(),
  open_hours: z.string(),
  is_open: z.boolean(),
  price_band: z.number().int().min(1).max(4),
  distance_km: z.number(),
  eta_minutes: z.number().int(),
});
export type SafeRestaurant = z.infer<typeof SafeRestaurantSchema>;

// MCP Tool Input Schemas
export const SearchRestaurantsInputSchema = z.object({
  query: z.string().max(120).optional(),
  cuisine: z.string().max(60).optional(),
  city: z.string().max(40).optional(),
  food_types: z.array(FoodTypeSchema).min(1).max(4).optional(),
  veg_only: z.boolean().optional(),
  nonveg_only: z.boolean().optional(),
  veg_type: VegTypeSchema.optional(),
  jain_only: z.boolean().optional(),
  max_price: z.number().int().positive().optional(),
  min_rating: z.number().min(0).max(5).optional(),
  max_eta: z.number().int().positive().optional(),
  max_spice: z.number().int().min(0).max(5).optional(),
  min_spice: z.number().int().min(0).max(5).optional(),
  extra_allergens: z.array(z.string()).optional(),
  restaurant_id: z.string().max(20).optional(),
  limit: z.number().int().min(1).max(20).default(8),
});
export type SearchRestaurantsInput = z.infer<typeof SearchRestaurantsInputSchema>;

export const GetMenuInputSchema = z.object({
  restaurant_id: z.string().min(1).max(20),
  query: z.string().max(120).optional(),
  veg_type: VegTypeSchema.optional(),
  jain_only: z.boolean().optional(),
  max_price: z.number().int().positive().optional(),
  max_spice: z.number().int().min(0).max(5).optional(),
  min_spice: z.number().int().min(0).max(5).optional(),
  extra_allergens: z.array(z.string()).optional(),
});
export type GetMenuInput = z.infer<typeof GetMenuInputSchema>;

export const AddToCartInputSchema = z.object({
  dish_id: z.string().min(1).max(20),
  quantity: z.number().int().min(0).max(50),
  mode: z.enum(["add", "set"]).default("add"),
  replace_cart: z.boolean().optional(),
  allow_multi_restaurant: z.boolean().optional(),
  max_total: z.number().int().positive().optional(),
  extra_allergens: z.array(z.string()).optional(),
});
export type AddToCartInput = z.infer<typeof AddToCartInputSchema>;

export const UpdateCartConstraintsInputSchema = z.object({
  max_total: z.number().int().positive().nullable().optional(),
  max_eta: z.number().int().positive().nullable().optional(),
  extra_allergens: z.array(z.string()).optional(),
});
export type UpdateCartConstraintsInput = z.infer<typeof UpdateCartConstraintsInputSchema>;

export const PreviewOrderInputSchema = z.object({
  acknowledge_high_value: z.boolean().default(false),
});
export type PreviewOrderInput = z.infer<typeof PreviewOrderInputSchema>;

export const PlaceOrderInputSchema = z.object({
  confirmation_id: z.string().min(1).max(128),
});
export type PlaceOrderInput = z.infer<typeof PlaceOrderInputSchema>;

export const TrackOrderInputSchema = z.object({
  order_id: z.string().min(1).max(64),
});
export type TrackOrderInput = z.infer<typeof TrackOrderInputSchema>;

export const CancelOrderInputSchema = z.object({
  order_id: z.string().min(1).max(64),
});
export type CancelOrderInput = z.infer<typeof CancelOrderInputSchema>;

// Cart & Order Outputs
export const CartItemViewSchema = z.object({
  dish_id: z.string(),
  restaurant_id: z.string().optional(),
  name: z.string(),
  veg_type: VegTypeSchema,
  jain_friendly: z.boolean(),
  spice_level: z.number().int(),
  allergens: z.array(AllergenSchema),
  unit_price: z.number().int(),
  quantity: z.number().int(),
  line_total: z.number().int(),
  prep_minutes: z.number().int(),
});

export const CartRestaurantInfoSchema = z.object({
  id: z.string(),
  name: z.string(),
  city: z.string(),
  cuisine: z.string(),
  rating: z.number(),
  open_hours: z.string(),
  is_open: z.boolean(),
  distance_km: z.number(),
});

export const CartRestaurantGroupSchema = z.object({
  restaurant: CartRestaurantInfoSchema,
  items: z.array(CartItemViewSchema),
  item_count: z.number().int(),
  subtotal: z.number().int(),
  eta_minutes: z.number().int(),
});

export const CartViewSchema = z.object({
  restaurant: CartRestaurantInfoSchema.nullable(),
  restaurant_groups: z.array(CartRestaurantGroupSchema).default([]),
  items: z.array(CartItemViewSchema),
  item_count: z.number().int(),
  total: z.number().int(),
  eta_minutes: z.number().int().nullable(),
  request_max_total: z.number().int().nullable(),
  request_max_eta: z.number().int().nullable(),
  session_allergens: z.array(AllergenSchema),
  effective_allergens: z.array(AllergenSchema),
  delivery_address: z.string(),
  warnings: z.array(z.string()),
  safety_badges: z.array(z.string()),
  has_active_confirmation: z.boolean(),
});
export type CartView = z.infer<typeof CartViewSchema>;

export const PreviewOrderOutputSchema = z.object({
  status: z.enum(["READY", "HIGH_VALUE_ACK_REQUIRED"]),
  confirmation_id: z.string().nullable(),
  expires_at: z.string().nullable(),
  cart: CartViewSchema,
  requires_high_value_ack: z.boolean(),
  high_value_threshold: z.number().int(),
  warnings: z.array(z.string()),
  message: z.string(),
});
export type PreviewOrderOutput = z.infer<typeof PreviewOrderOutputSchema>;

export const OrderEventViewSchema = z.object({
  status: OrderStatusSchema,
  time: z.string(),
  note: z.string().nullable().optional(),
});

export const OrderViewSchema = z.object({
  id: z.string(),
  restaurant_id: z.string(),
  restaurant_name: z.string(),
  status: OrderStatusSchema,
  total: z.number().int(),
  eta_minutes: z.number().int(),
  remaining_minutes: z.number().int(),
  delivery_address: z.string(),
  created_at: z.string(),
  can_cancel: z.boolean(),
  items: z.array(
    z.object({
      dish_id: z.string(),
      name: z.string(),
      unit_price: z.number().int(),
      quantity: z.number().int(),
      line_total: z.number().int(),
      veg_type: VegTypeSchema,
      spice_level: z.number().int(),
    }),
  ),
  events: z.array(OrderEventViewSchema),
});
export type OrderView = z.infer<typeof OrderViewSchema>;

