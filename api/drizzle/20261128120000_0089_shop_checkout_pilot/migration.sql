ALTER TABLE "orders"
  ADD COLUMN "delivery_area_id" text,
  ADD COLUMN "delivery_area_label" text,
  ADD COLUMN "delivery_fee_kobo" integer DEFAULT 0 NOT NULL,
  ADD CONSTRAINT "orders_delivery_fee_nonnegative" CHECK ("delivery_fee_kobo" >= 0);
--> statement-breakpoint
ALTER TABLE "payment_attempts" ADD COLUMN "shop_initialization_lease_until" timestamp with time zone;
--> statement-breakpoint
CREATE TABLE "shop_checkout_acceptances" (
  "order_id" uuid PRIMARY KEY REFERENCES "orders"("id") ON DELETE CASCADE,
  "farm_id" uuid NOT NULL REFERENCES "farms"("id"),
  "account_id" uuid NOT NULL REFERENCES "customer_accounts"("id"),
  "idempotency_key" uuid NOT NULL,
  "request_hash" text NOT NULL,
  "recurrence_saved" boolean NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "shop_checkout_acceptances_scope_uq"
  ON "shop_checkout_acceptances" ("farm_id", "account_id", "idempotency_key");
