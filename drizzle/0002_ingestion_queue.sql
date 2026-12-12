CREATE TABLE "ingestion_queue" (
	"id" text PRIMARY KEY NOT NULL,
	"source_kind" text NOT NULL,
	"external_id" text NOT NULL,
	"revision" text NOT NULL,
	"content_hash" text,
	"occurred_at" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"exempt_reason" text,
	"payload" jsonb,
	"screening_event_id" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_retry_at" timestamp with time zone DEFAULT '1970-01-01T00:00:00.000Z' NOT NULL,
	"lease_until" timestamp with time zone DEFAULT '1970-01-01T00:00:00.000Z' NOT NULL,
	"last_error" text,
	"enqueued_at" timestamp with time zone NOT NULL,
	"scanned_at" timestamp with time zone,
	"promoted_at" timestamp with time zone,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "ingestion_queue_source_kind_check" CHECK ("ingestion_queue"."source_kind" in ('imessage','email','screenshot','finance')),
	CONSTRAINT "ingestion_queue_status_check" CHECK ("ingestion_queue"."status" in ('pending','scanning','clean','flagged','released','exempt','failed','deleted'))
);
--> statement-breakpoint
CREATE TABLE "ingestion_scan_events" (
	"id" text PRIMARY KEY NOT NULL,
	"queue_item_id" text NOT NULL,
	"source_kind" text NOT NULL,
	"verdict" text NOT NULL,
	"provider" text,
	"label" text,
	"score" double precision,
	"filters" jsonb,
	"duration_ms" integer,
	"screening_event_id" text,
	"scanned_at" timestamp with time zone NOT NULL,
	CONSTRAINT "ingestion_scan_events_source_kind_check" CHECK ("ingestion_scan_events"."source_kind" in ('imessage','email','screenshot','finance')),
	CONSTRAINT "ingestion_scan_events_verdict_check" CHECK ("ingestion_scan_events"."verdict" in ('clean','flagged','error')),
	CONSTRAINT "ingestion_scan_events_score_check" CHECK ("ingestion_scan_events"."score" is null or ("ingestion_scan_events"."score" >= 0 and "ingestion_scan_events"."score" <= 1))
);
--> statement-breakpoint
ALTER TABLE "screening_events" ADD COLUMN "source_kind" text;--> statement-breakpoint
ALTER TABLE "screening_events" ADD COLUMN "ingestion_item_id" text;--> statement-breakpoint
ALTER TABLE "screening_events" ADD COLUMN "source_summary" text;--> statement-breakpoint
ALTER TABLE "ingestion_queue" ADD CONSTRAINT "ingestion_queue_screening_event_id_screening_events_id_fk" FOREIGN KEY ("screening_event_id") REFERENCES "screening_events"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "ingestion_queue_source_external" ON "ingestion_queue" USING btree ("source_kind","external_id");--> statement-breakpoint
CREATE INDEX "ingestion_queue_claim" ON "ingestion_queue" USING btree ("status","next_retry_at","lease_until","enqueued_at");--> statement-breakpoint
CREATE INDEX "ingestion_queue_source_status" ON "ingestion_queue" USING btree ("source_kind","status");--> statement-breakpoint
CREATE INDEX "ingestion_queue_occurred" ON "ingestion_queue" USING btree ("source_kind","occurred_at");--> statement-breakpoint
CREATE INDEX "ingestion_scan_events_kind_at" ON "ingestion_scan_events" USING btree ("source_kind","scanned_at");--> statement-breakpoint
CREATE INDEX "ingestion_scan_events_screening" ON "ingestion_scan_events" USING btree ("screening_event_id");--> statement-breakpoint
CREATE INDEX "screening_events_source_kind" ON "screening_events" USING btree ("source_kind","at");--> statement-breakpoint
CREATE INDEX "screening_events_ingestion_item" ON "screening_events" USING btree ("ingestion_item_id");