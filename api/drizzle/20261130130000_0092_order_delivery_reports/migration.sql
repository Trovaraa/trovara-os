CREATE TABLE "order_delivery_reports" (
  "order_id" uuid NOT NULL REFERENCES "orders"("id") ON DELETE CASCADE,
  "side" text NOT NULL,
  "actor_id" uuid NOT NULL,
  "recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
  "items" jsonb NOT NULL,
  PRIMARY KEY ("order_id", "side"),
  CONSTRAINT "order_delivery_reports_side_check" CHECK ("side" IN ('dispatch', 'customer')),
  CONSTRAINT "order_delivery_reports_items_check" CHECK (jsonb_typeof("items") = 'array')
);
