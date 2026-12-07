-- AlterTable
ALTER TABLE `category_annual_plans` ADD COLUMN `keep_surplus` BOOLEAN NOT NULL DEFAULT true;

-- CreateTable
CREATE TABLE `annual_plan_moves` (
    `move_id` BIGINT NOT NULL AUTO_INCREMENT,
    `users_user_id` BIGINT NOT NULL,
    `year` INTEGER NOT NULL,
    `source_category_id` BIGINT NOT NULL,
    `destination_category_id` BIGINT NULL,
    `amount` BIGINT NOT NULL,
    `moved_timestamp` BIGINT NOT NULL DEFAULT 0,

    INDEX `annual_plan_moves_user_year_idx`(`users_user_id`, `year`),
    INDEX `annual_plan_moves_source_idx`(`source_category_id`),
    INDEX `annual_plan_moves_destination_idx`(`destination_category_id`),
    PRIMARY KEY (`move_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `annual_plan_moves` ADD CONSTRAINT `annual_plan_moves_source_fk` FOREIGN KEY (`source_category_id`) REFERENCES `categories`(`category_id`) ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE `annual_plan_moves` ADD CONSTRAINT `annual_plan_moves_destination_fk` FOREIGN KEY (`destination_category_id`) REFERENCES `categories`(`category_id`) ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE `annual_plan_moves` ADD CONSTRAINT `annual_plan_moves_users_user_id_fk` FOREIGN KEY (`users_user_id`) REFERENCES `users`(`user_id`) ON DELETE CASCADE ON UPDATE NO ACTION;
