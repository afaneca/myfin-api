-- AlterTable
ALTER TABLE `invest_assets` ADD COLUMN `price_symbol` VARCHAR(32) NULL,
    ADD COLUMN `price_currency` VARCHAR(8) NULL,
    ADD COLUMN `price_status` VARCHAR(20) NULL,
    ADD COLUMN `price_synced_at` BIGINT NULL,
    ADD COLUMN `price_linked_at` BIGINT NULL;

-- AlterTable
ALTER TABLE `invest_asset_evo_snapshot` ADD COLUMN `price_used` DECIMAL(20, 8) NULL;

-- CreateTable
CREATE TABLE `market_prices` (
    `provider` VARCHAR(20) NOT NULL,
    `symbol` VARCHAR(32) NOT NULL,
    `date` CHAR(10) NOT NULL,
    `close` DECIMAL(20, 8) NOT NULL,
    `currency` VARCHAR(8) NOT NULL,
    `fetched_at` BIGINT NOT NULL,

    PRIMARY KEY (`provider`, `symbol`, `date`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `market_splits` (
    `provider` VARCHAR(20) NOT NULL,
    `symbol` VARCHAR(32) NOT NULL,
    `date` CHAR(10) NOT NULL,
    `numerator` DECIMAL(12, 4) NOT NULL,
    `denominator` DECIMAL(12, 4) NOT NULL,
    `fetched_at` BIGINT NOT NULL,

    PRIMARY KEY (`provider`, `symbol`, `date`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
