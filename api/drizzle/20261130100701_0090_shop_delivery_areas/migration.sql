CREATE TABLE "shop_delivery_areas" (
  "farm_id" uuid NOT NULL REFERENCES "farms"("id") ON DELETE CASCADE,
  "id" text NOT NULL,
  "label" text NOT NULL,
  "delivery_fee_kobo" integer NOT NULL,
  "slot_capacity" integer NOT NULL,
  "active" boolean DEFAULT true NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  PRIMARY KEY ("farm_id", "id"),
  CONSTRAINT "shop_delivery_areas_id_check" CHECK ("id" ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  CONSTRAINT "shop_delivery_areas_label_check" CHECK (char_length(trim("label")) BETWEEN 1 AND 100),
  CONSTRAINT "shop_delivery_areas_fee_check" CHECK ("delivery_fee_kobo" >= 0),
  CONSTRAINT "shop_delivery_areas_capacity_check" CHECK ("slot_capacity" > 0)
);
