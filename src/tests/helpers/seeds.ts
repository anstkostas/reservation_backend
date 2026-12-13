import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import type {
  Prisma,
  User,
  Restaurant,
  Reservation,
  Tag,
  TagCategory,
} from "../../generated/prisma/index.js";
import { testPrisma } from "./testPrismaClient.js";
import { SALT_ROUNDS } from "../../constants/index.js";

export const testSeeds = {
  /**
   * Creates a tag and links it to a restaurant. The key is `<name>_<random>`, so a row left behind
   * by a crashed run cannot collide with tags.key later. Deleting the restaurant removes only the
   * link — callers must delete the returned tag themselves.
   */
  async createTag(
    restaurantId: string,
    tag: { name: string; category: TagCategory },
    tx?: Prisma.TransactionClient
  ): Promise<Tag> {
    const client = tx ?? testPrisma;
    return client.tag.create({
      data: {
        key: `${tag.name}_${randomUUID().slice(0, 8)}`,
        category: tag.category,
        restaurants: { create: { restaurant: { connect: { id: restaurantId } } } },
      },
    });
  },

  async createUser(
    overrides: Partial<Prisma.UserCreateInput> = {},
    tx?: Prisma.TransactionClient
  ): Promise<User> {
    const client = tx ?? testPrisma;
    const password = await bcrypt.hash("Test@1234", SALT_ROUNDS);
    return client.user.create({
      data: {
        firstname: "Test",
        lastname: "User",
        email: `test-${Date.now()}@example.com`,
        password,
        role: "customer",
        ...overrides,
      },
    });
  },

  async createRestaurant(
    overrides: Partial<Prisma.RestaurantCreateInput> = {},
    tx?: Prisma.TransactionClient
  ): Promise<Restaurant> {
    const client = tx ?? testPrisma;
    return client.restaurant.create({
      data: {
        name: "Test Restaurant",
        description: "A test restaurant",
        address: "1 Test Street",
        phone: "0000000000",
        capacity: 5,
        logoUrl: "https://example.com/logo.png",
        coverImageUrl: "https://example.com/cover.png",
        ...overrides,
      },
    });
  },

  async createReservation(
    data: {
      restaurantId: string;
      customerId: string;
      scheduledAt?: Date;
      people?: number;
      status?: "active" | "canceled" | "completed" | "no_show";
    },
    tx?: Prisma.TransactionClient
  ): Promise<Reservation> {
    const client = tx ?? testPrisma;
    // Default: 3 hours from now — within booking window, past min lead time
    const scheduledAt = data.scheduledAt ?? new Date(Date.now() + 3 * 60 * 60 * 1000);
    return client.reservation.create({
      data: {
        scheduledAt,
        people: data.people ?? 2,
        status: data.status ?? "active",
        restaurant: { connect: { id: data.restaurantId } },
        customer: { connect: { id: data.customerId } },
      },
    });
  },
};
