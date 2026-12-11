-- AlterTable
ALTER TABLE `users` ADD COLUMN `mcp_enabled` BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE `mcp_oauth_clients` (
    `client_id` VARCHAR(255) NOT NULL,
    `client_name` VARCHAR(255) NOT NULL,
    `redirect_uris` TEXT NOT NULL,
    `created_timestamp` BIGINT NOT NULL DEFAULT 0,

    PRIMARY KEY (`client_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `mcp_grants` (
    `grant_id` BIGINT NOT NULL AUTO_INCREMENT,
    `users_user_id` BIGINT NOT NULL,
    `kind` VARCHAR(16) NOT NULL,
    `client_id` VARCHAR(2048) NULL,
    `name` VARCHAR(255) NOT NULL,
    `access_mode` VARCHAR(16) NOT NULL,
    `created_timestamp` BIGINT NOT NULL DEFAULT 0,
    `last_used_timestamp` BIGINT NULL,
    `revoked_timestamp` BIGINT NULL,

    INDEX `mcp_grants_user_idx`(`users_user_id`),
    PRIMARY KEY (`grant_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `mcp_auth_codes` (
    `code_hash` CHAR(64) NOT NULL,
    `users_user_id` BIGINT NOT NULL,
    `client_id` VARCHAR(2048) NOT NULL,
    `client_name` VARCHAR(255) NOT NULL,
    `redirect_uri` VARCHAR(2048) NOT NULL,
    `code_challenge` VARCHAR(128) NOT NULL,
    `resource` VARCHAR(2048) NOT NULL,
    `access_mode` VARCHAR(16) NOT NULL,
    `expires_timestamp` BIGINT NOT NULL,
    `used_timestamp` BIGINT NULL,
    `grant_id` BIGINT NULL,

    INDEX `mcp_auth_codes_user_idx`(`users_user_id`),
    PRIMARY KEY (`code_hash`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `mcp_tokens` (
    `token_hash` CHAR(64) NOT NULL,
    `grant_id` BIGINT NOT NULL,
    `type` VARCHAR(16) NOT NULL,
    `resource` VARCHAR(2048) NOT NULL,
    `expires_timestamp` BIGINT NULL,
    `created_timestamp` BIGINT NOT NULL DEFAULT 0,
    `consumed_timestamp` BIGINT NULL,

    INDEX `mcp_tokens_grant_idx`(`grant_id`),
    PRIMARY KEY (`token_hash`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `mcp_grants` ADD CONSTRAINT `mcp_grants_users_user_id_fk` FOREIGN KEY (`users_user_id`) REFERENCES `users`(`user_id`) ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE `mcp_auth_codes` ADD CONSTRAINT `mcp_auth_codes_users_user_id_fk` FOREIGN KEY (`users_user_id`) REFERENCES `users`(`user_id`) ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE `mcp_tokens` ADD CONSTRAINT `mcp_tokens_grant_id_fk` FOREIGN KEY (`grant_id`) REFERENCES `mcp_grants`(`grant_id`) ON DELETE CASCADE ON UPDATE NO ACTION;

