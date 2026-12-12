ALTER TABLE `gamesModes` ADD `queueMinTables` integer DEFAULT 2 NOT NULL;--> statement-breakpoint
ALTER TABLE `users` ADD `queueGameModeId` integer REFERENCES gamesModes(id) ON DELETE set null;--> statement-breakpoint
ALTER TABLE `users` ADD `queueJoinedAt` integer;--> statement-breakpoint
ALTER TABLE `users` ADD `queueVote` text;