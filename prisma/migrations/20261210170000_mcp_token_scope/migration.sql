-- Scope an access token was narrowed to at refresh; NULL means every scope of its grant
ALTER TABLE `mcp_tokens` ADD COLUMN `scope` VARCHAR(32) NULL;
