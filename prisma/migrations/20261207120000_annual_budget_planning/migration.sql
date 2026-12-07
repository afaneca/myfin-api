-- AlterTable
ALTER TABLE `users` ADD COLUMN `annual_planning_enabled` BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE `annual_plan_years` (
    `users_user_id` BIGINT NOT NULL,
    `year` INTEGER NOT NULL,
    `version` INTEGER NOT NULL DEFAULT 0,
    `updated_timestamp` BIGINT NOT NULL DEFAULT 0,

    PRIMARY KEY (`users_user_id`, `year`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `category_annual_plans` (
    `users_user_id` BIGINT NOT NULL,
    `categories_category_id` BIGINT NOT NULL,
    `year` INTEGER NOT NULL,
    `margin_amount` BIGINT NOT NULL DEFAULT 0,

    INDEX `category_annual_plans_user_year_idx`(`users_user_id`, `year`),
    INDEX `category_annual_plans_category_idx`(`categories_category_id`),
    PRIMARY KEY (`users_user_id`, `categories_category_id`, `year`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `category_surplus_routes` (
    `route_id` BIGINT NOT NULL AUTO_INCREMENT,
    `users_user_id` BIGINT NOT NULL,
    `year` INTEGER NOT NULL,
    `source_category_id` BIGINT NOT NULL,
    `destination_category_id` BIGINT NULL,
    `percent` INTEGER NOT NULL,
    `sort_order` INTEGER NOT NULL DEFAULT 0,

    INDEX `category_surplus_routes_source_idx`(`source_category_id`),
    INDEX `category_surplus_routes_destination_idx`(`destination_category_id`),
    UNIQUE INDEX `category_surplus_routes_unique_route`(`users_user_id`, `year`, `source_category_id`, `destination_category_id`),
    PRIMARY KEY (`route_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `annual_plan_years` ADD CONSTRAINT `annual_plan_years_users_user_id_fk` FOREIGN KEY (`users_user_id`) REFERENCES `users`(`user_id`) ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE `category_annual_plans` ADD CONSTRAINT `category_annual_plans_category_fk` FOREIGN KEY (`categories_category_id`) REFERENCES `categories`(`category_id`) ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE `category_annual_plans` ADD CONSTRAINT `category_annual_plans_users_user_id_fk` FOREIGN KEY (`users_user_id`) REFERENCES `users`(`user_id`) ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE `category_surplus_routes` ADD CONSTRAINT `category_surplus_routes_source_fk` FOREIGN KEY (`source_category_id`) REFERENCES `categories`(`category_id`) ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE `category_surplus_routes` ADD CONSTRAINT `category_surplus_routes_destination_fk` FOREIGN KEY (`destination_category_id`) REFERENCES `categories`(`category_id`) ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE `category_surplus_routes` ADD CONSTRAINT `category_surplus_routes_users_user_id_fk` FOREIGN KEY (`users_user_id`) REFERENCES `users`(`user_id`) ON DELETE CASCADE ON UPDATE NO ACTION;

