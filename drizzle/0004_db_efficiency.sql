CREATE INDEX "workflow_runs_latest" ON "workflow_runs" USING btree ("workflow_id","ordinal" desc);--> statement-breakpoint
CREATE INDEX "activity_by_decision" ON "activity_items" USING btree ("decision_id");--> statement-breakpoint
CREATE INDEX "screening_events_hash" ON "screening_events" USING btree ("content_hash");