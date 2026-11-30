ALTER TABLE "shop_delivery_areas"
  ADD COLUMN "state" text,
  ADD COLUMN "location" text,
  ADD CONSTRAINT "shop_delivery_areas_geography_check" CHECK (
    ("state" IS NULL AND "location" IS NULL)
    OR ("state" IS NOT NULL AND "location" IS NOT NULL
      AND char_length(trim("state")) BETWEEN 1 AND 49
      AND char_length(trim("location")) BETWEEN 1 AND 49
      AND "label" = "location" || ', ' || "state")
  );
