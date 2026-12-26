-- DropForeignKey
ALTER TABLE `invest_desired_allocations` DROP FOREIGN KEY `invest_desired_allocations_users_user_id_fk`;

-- DropTable
DROP TABLE `invest_desired_allocations`;
