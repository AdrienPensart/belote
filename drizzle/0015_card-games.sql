CREATE TABLE `card_games` (
	`table_id` integer PRIMARY KEY NOT NULL,
	`seed` text NOT NULL,
	`first_seat` integer NOT NULL,
	`seats` text NOT NULL,
	`answers` text NOT NULL,
	`bots` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`table_id`) REFERENCES `tables`(`id`) ON UPDATE no action ON DELETE cascade
);
