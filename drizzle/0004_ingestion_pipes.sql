CREATE TABLE "ingestion_pipes" (
	"id" text PRIMARY KEY NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"kind" text NOT NULL,
	"topic" text DEFAULT 'general' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"poll_interval_secs" integer DEFAULT 1800 NOT NULL,
	"config" jsonb NOT NULL,
	"guards" jsonb NOT NULL,
	"etag" text,
	"last_modified" text,
	"cursor" text,
	"status" text DEFAULT 'idle' NOT NULL,
	"consecutive_failures" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"last_fetched_at" timestamp with time zone,
	"last_new_item_at" timestamp with time zone,
	"next_poll_at" timestamp with time zone DEFAULT '1970-01-01T00:00:00.000Z' NOT NULL,
	"lease_until" timestamp with time zone DEFAULT '1970-01-01T00:00:00.000Z' NOT NULL,
	"retention_days" integer DEFAULT 30 NOT NULL,
	"created_by" text DEFAULT 'user' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "ingestion_pipes_slug_unique" UNIQUE("slug"),
	CONSTRAINT "ingestion_pipes_kind_check" CHECK ("ingestion_pipes"."kind" in ('syndication','json_api','webhook','search_query')),
	CONSTRAINT "ingestion_pipes_status_check" CHECK ("ingestion_pipes"."status" in ('idle','ok','error','paused')),
	CONSTRAINT "ingestion_pipes_creator_check" CHECK ("ingestion_pipes"."created_by" in ('user','agent','system')),
	CONSTRAINT "ingestion_pipes_interval_check" CHECK ("ingestion_pipes"."poll_interval_secs" >= 300),
	CONSTRAINT "ingestion_pipes_retention_check" CHECK ("ingestion_pipes"."retention_days" >= 1)
);
--> statement-breakpoint
CREATE TABLE "pipe_items" (
	"id" text PRIMARY KEY NOT NULL,
	"pipe_id" text NOT NULL,
	"guid" text,
	"canonical_url" text,
	"content_hash" text NOT NULL,
	"dedup_key" text NOT NULL,
	"title" text NOT NULL,
	"url" text,
	"author" text,
	"summary" text,
	"body_text" text,
	"raw_meta" jsonb NOT NULL,
	"embedding" vector,
	"embedding_model" text,
	"published_at" timestamp with time zone,
	"fetched_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ingestion_queue" DROP CONSTRAINT "ingestion_queue_source_kind_check";--> statement-breakpoint
ALTER TABLE "ingestion_scan_events" DROP CONSTRAINT "ingestion_scan_events_source_kind_check";--> statement-breakpoint
ALTER TABLE "pipe_items" ADD CONSTRAINT "pipe_items_pipe_id_ingestion_pipes_id_fk" FOREIGN KEY ("pipe_id") REFERENCES "public"."ingestion_pipes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ingestion_pipes_due" ON "ingestion_pipes" USING btree ("next_poll_at","lease_until") WHERE "ingestion_pipes"."enabled" = true AND "ingestion_pipes"."kind" <> 'webhook';--> statement-breakpoint
CREATE INDEX "ingestion_pipes_topic" ON "ingestion_pipes" USING btree ("topic","enabled");--> statement-breakpoint
CREATE UNIQUE INDEX "pipe_items_pipe_dedup" ON "pipe_items" USING btree ("pipe_id","dedup_key");--> statement-breakpoint
CREATE INDEX "pipe_items_canonical_url" ON "pipe_items" USING btree ("canonical_url");--> statement-breakpoint
CREATE INDEX "pipe_items_fetched" ON "pipe_items" USING btree ("fetched_at","id");--> statement-breakpoint
CREATE INDEX "pipe_items_expires" ON "pipe_items" USING btree ("expires_at");--> statement-breakpoint
ALTER TABLE "ingestion_queue" ADD CONSTRAINT "ingestion_queue_source_kind_check" CHECK ("ingestion_queue"."source_kind" in ('imessage','email','screenshot','finance','pipe'));--> statement-breakpoint
ALTER TABLE "ingestion_scan_events" ADD CONSTRAINT "ingestion_scan_events_source_kind_check" CHECK ("ingestion_scan_events"."source_kind" in ('imessage','email','screenshot','finance','pipe'));