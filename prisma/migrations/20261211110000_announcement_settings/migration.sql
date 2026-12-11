-- Last "What's new" announcement the user has seen (NULL until the app records a first one), and whether new
-- announcements open by themselves after login
ALTER TABLE `users` ADD COLUMN `last_seen_announcement_id` INTEGER NULL,
    ADD COLUMN `show_announcements_on_login` BOOLEAN NOT NULL DEFAULT true;

-- Existing users get the announcements published with this release; users created later start at NULL
UPDATE `users` SET `last_seen_announcement_id` = 0;
