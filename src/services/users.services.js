import { users } from "#models/user.model.js"
import logger from "#config/logger.js";
import { db } from "#config/database.js"

export const getAllUsers = async () => {
    try {
        const allUsers = await db.select({
            id: users.id,
            email: users.email,
            name: users.name,
            role: users.role,
            created_at: users.createdAt,
            updated_at: users.updatedAt,
        }).from(users);

        return allUsers;
    } catch (e) {
        logger.console.error(('Error getting users', e));
        throw error;
    }
}