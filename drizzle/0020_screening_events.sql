CREATE TABLE `screening_events` (
	`id` text PRIMARY KEY NOT NULL,
	`at` integer NOT NULL,
	`outcome` text NOT NULL,
	`boundary` text,
	`origin` text,
	`label` text,
	`score` real,
	`filters` text,
	`provider` text,
	`error` text,
	`content` text NOT NULL,
	`content_chars` integer NOT NULL,
	`content_hash` text NOT NULL,
	`tool` text,
	`tool_args` text,
	`service` text,
	`component` text,
	`run_id` text,
	`workflow` text,
	`session_id` text,
	CONSTRAINT "screening_events_outcome" CHECK("screening_events"."outcome" in ('quarantined','blocked','observed','error')),
	CONSTRAINT "screening_events_score" CHECK("screening_events"."score" is null or ("screening_events"."score" >= 0 and "screening_events"."score" <= 1))
) STRICT;
--> statement-breakpoint
CREATE INDEX `screening_events_at` ON `screening_events` (`at`);--> statement-breakpoint
CREATE INDEX `screening_events_run` ON `screening_events` (`run_id`);