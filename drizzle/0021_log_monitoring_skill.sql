ALTER TABLE `log_monitor_scans` ADD `pending_failure` integer;--> statement-breakpoint
ALTER TABLE `skills` ADD `on_flagged_output` text DEFAULT 'withhold' NOT NULL;