-- AlterTable
ALTER TABLE `accounts` ADD COLUMN `follows_asset_value` BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE `categories` ADD COLUMN `system_key` VARCHAR(32) NULL;

-- AlterTable
ALTER TABLE `invest_assets` ADD COLUMN `accounts_account_id` BIGINT NULL;

-- CreateIndex
CREATE UNIQUE INDEX `uq_categories_user_system_key` ON `categories`(`users_user_id`, `system_key`);

-- CreateIndex
CREATE INDEX `fk_invest_assets_accounts_idx` ON `invest_assets`(`accounts_account_id`);

-- AddForeignKey
ALTER TABLE `invest_assets` ADD CONSTRAINT `invest_assets_accounts_account_id_fk` FOREIGN KEY (`accounts_account_id`) REFERENCES `accounts`(`account_id`) ON DELETE NO ACTION ON UPDATE NO ACTION;
