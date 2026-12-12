ALTER TABLE `users` ADD `lastConnection` integer;--> statement-breakpoint
-- Best-effort backfill: sessions were extended to "now + 1 day" on every authenticated request.
UPDATE `users` SET `lastConnection` = `tokenValidity` - 86400000 WHERE `tokenValidity` IS NOT NULL;
