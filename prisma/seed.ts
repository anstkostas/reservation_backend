import bcrypt from "bcryptjs";
import { Role, ReservationStatus, TagCategory } from "../src/generated/prisma/index.js";
import { prisma } from "../src/config/prismaClient.js";
import { SALT_ROUNDS } from "../src/constants/index.js";

// the seed is the closed list of tags; clients hold a label for each key
const CUISINE_KEYS = ["greek", "seafood", "italian", "grill", "asian", "vegetarian", "modern", "deli"] as const;
const FEATURE_KEYS = [
  "sea_view",
  "outdoor_seating",
  "family_friendly",
  "romantic",
  "live_music",
  "parking",
  "wheelchair_access",
  "card_payment",
  "pet_friendly",
  "vegetarian_options",
] as const;

type TagKey = (typeof CUISINE_KEYS)[number] | (typeof FEATURE_KEYS)[number];

const TAGS_BY_RESTAURANT: Record<string, TagKey[]> = {
  "Ocean View Taverna": ["greek", "seafood", "sea_view", "outdoor_seating", "romantic", "card_payment"],
  "Mountain Grill": ["grill", "greek", "parking", "family_friendly", "pet_friendly"],
  "Urban Bistro": ["modern", "romantic", "card_payment", "wheelchair_access"],
  "Garden Café": ["deli", "outdoor_seating", "pet_friendly", "vegetarian_options"],
  "Sunset Deli": ["deli", "outdoor_seating", "family_friendly", "card_payment"],
  "The Steakhouse": ["grill", "romantic", "parking", "card_payment"],
  "Pasta Palace": ["italian", "family_friendly", "vegetarian_options", "wheelchair_access", "card_payment"],
  "Sushi Corner": ["asian", "seafood", "card_payment", "vegetarian_options"],
  "Vegan Delight": ["vegetarian", "vegetarian_options", "wheelchair_access", "pet_friendly"],
  "Mediterraneo": ["greek", "italian", "live_music", "outdoor_seating", "parking"],
};

/**
 * Returns a random scheduledAt within ±15 days of now, with a random
 * hour between 15:00 and 23:00, and whether it falls in the past.
 * Kept within ±15 days so e2e tests can safely book at +30 days
 * without hitting a seed-data conflict.
 */
function getRandomScheduledAt(): { scheduledAt: Date; inPast: boolean } {
  const now = new Date();
  const halfMonth = 15 * 24 * 60 * 60 * 1000;
  const randomOffset = Math.floor(Math.random() * (2 * halfMonth + 1)) - halfMonth;
  const scheduledAt = new Date(now.getTime() + randomOffset);
  const hour = 19 + Math.floor(Math.random() * 9) - 4; // 15–23
  scheduledAt.setHours(hour, 0, 0, 0);
  return { scheduledAt, inPast: scheduledAt < now };
}

async function main(): Promise<void> {
  const passwordHash = (password: string): Promise<string> =>
    bcrypt.hash(password, SALT_ROUNDS);

  // --- Users ---
  await prisma.user.createMany({
    data: [
      { firstname: "Owner", lastname: "One", email: "owner1@restaurant.com", password: await passwordHash("rest123"), role: Role.owner },
      { firstname: "Owner", lastname: "Two", email: "owner2@restaurant.com", password: await passwordHash("rest123"), role: Role.owner },
      { firstname: "Owner", lastname: "Three", email: "owner3@restaurant.com", password: await passwordHash("rest123"), role: Role.owner },
      { firstname: "Owner", lastname: "Four", email: "owner4@restaurant.com", password: await passwordHash("rest123"), role: Role.owner },
      { firstname: "Owner", lastname: "Five", email: "owner5@restaurant.com", password: await passwordHash("rest123"), role: Role.owner },
      { firstname: "Owner", lastname: "Six", email: "owner6@restaurant.com", password: await passwordHash("rest123"), role: Role.owner },
      { firstname: "Customer", lastname: "One", email: "customer1@test.com", password: await passwordHash("cust123"), role: Role.customer },
      { firstname: "Customer", lastname: "Two", email: "customer2@test.com", password: await passwordHash("cust123"), role: Role.customer },
    ],
  });

  const owners = await prisma.user.findMany({ where: { role: Role.owner } });
  const customers = await prisma.user.findMany({ where: { role: Role.customer } });

  // --- Restaurants ---
  await prisma.restaurant.createMany({
    data: [
      { name: "Ocean View Taverna", description: "Fresh seafood with a beautiful sea view.", capacity: 25, address: "123 Seaside Blvd", phone: "5550101", logoUrl: "https://images.unsplash.com/photo-1615141982883-c7ad0e69fd62?q=80&w=200&auto=format&fit=crop&ixlib=rb-4.1.0&ixid=M3wxMjA3fDB8MHxwaG90by1wYWdlfHx8fGVufDB8fHx8fA%3D%3D", coverImageUrl: "https://images.unsplash.com/photo-1698676972614-9cf3e93b7f77?q=80&w=1200&auto=format&fit=crop&ixlib=rb-4.1.0&ixid=M3wxMjA3fDB8MHxwaG90by1wYWdlfHx8fGVufDB8fHx8fA%3D%3D", priceLevel: 3, website: "https://example.com/ocean-view-taverna", ownerId: owners[0]?.id ?? null },
      { name: "Mountain Grill", description: "Traditional grill house in the mountains.", capacity: 40, address: "456 Highland Dr", phone: "5550102", logoUrl: "https://images.unsplash.com/photo-1555396273-367ea4eb4db5?q=80&w=200&auto=format&fit=crop", coverImageUrl: "https://images.unsplash.com/photo-1543007630-9710e4a00a20?q=80&w=1200&auto=format&fit=crop", priceLevel: 2, website: "https://example.com/mountain-grill", ownerId: owners[1]?.id ?? null },
      { name: "Urban Bistro", description: "Modern cuisine in the city center.", capacity: 10, address: "789 Downtown Ave", phone: "5550103", logoUrl: "https://images.unsplash.com/photo-1559339352-11d035aa65de?q=80&w=200&auto=format&fit=crop", coverImageUrl: "https://images.unsplash.com/photo-1514933651103-005eec06c04b?q=80&w=1200&auto=format&fit=crop", priceLevel: 3, website: "https://example.com/urban-bistro", ownerId: owners[2]?.id ?? null },
      { name: "Garden Café", description: "Cozy café with outdoor seating in a lush garden.", capacity: 40, address: "321 Park Lane", phone: "5550104", logoUrl: "https://images.unsplash.com/photo-1505253304499-671c55fb57fe?q=80&w=200&auto=format&fit=crop", coverImageUrl: "https://images.unsplash.com/photo-1554118811-1e0d58224f24?q=80&w=1200&auto=format&fit=crop", priceLevel: 1, website: "https://example.com/garden-cafe", ownerId: owners[3]?.id ?? null },
      { name: "Sunset Deli", description: "Casual deli with sandwiches and fresh salads.", capacity: 15, address: "654 Beach Rd", phone: "5550105", logoUrl: "https://images.unsplash.com/photo-1554433607-66b5efe9d304?q=80&w=200&auto=format&fit=crop", coverImageUrl: "https://images.unsplash.com/photo-1601606903106-8cee0dc66cdc?q=80&w=1200&auto=format&fit=crop&ixlib=rb-4.1.0&ixid=M3wxMjA3fDB8MHxwaG90by1wYWdlfHx8fGVufDB8fHx8fA%3D%3D", priceLevel: 1, website: "https://example.com/sunset-deli", ownerId: owners[4]?.id ?? null },
      { name: "The Steakhouse", description: "Premium steaks grilled to perfection.", capacity: 30, address: "987 Meatpacker St", phone: "5550106", logoUrl: "https://images.unsplash.com/photo-1504674900247-0877df9cc836?q=80&w=200&auto=format&fit=crop", coverImageUrl: "https://images.unsplash.com/photo-1544148103-0773bf10d330?q=80&w=1200&auto=format&fit=crop", priceLevel: 4, website: "https://example.com/the-steakhouse", ownerId: owners[5]?.id ?? null },
      { name: "Pasta Palace", description: "Homemade pasta and Italian classics.", capacity: 70, address: "147 Little Italy Way", phone: "5550107", logoUrl: "https://images.unsplash.com/photo-1563379926898-05f4575a45d8?q=80&w=200&auto=format&fit=crop", coverImageUrl: "https://images.unsplash.com/photo-1473093295043-cdd812d0e601?q=80&w=1200&auto=format&fit=crop", priceLevel: 2, website: "https://example.com/pasta-palace", ownerId: null },
      { name: "Sushi Corner", description: "Fresh sushi and Japanese delicacies.", capacity: 20, address: "258 Tokyo St", phone: "5550108", logoUrl: "https://images.unsplash.com/photo-1553621042-f6e147245754?q=80&w=200&auto=format&fit=crop", coverImageUrl: "https://images.unsplash.com/photo-1568018508399-e53bc8babdde?q=80&w=1200&auto=format&fit=crop&ixlib=rb-4.1.0&ixid=M3wxMjA3fDB8MHxwaG90by1wYWdlfHx8fGVufDB8fHx8fA%3D%3D", priceLevel: 3, website: "https://example.com/sushi-corner", ownerId: null },
      { name: "Vegan Delight", description: "100% plant-based menu with healthy options.", capacity: 50, address: "369 Green St", phone: "5550109", logoUrl: "https://images.unsplash.com/photo-1512621776951-a57141f2eefd?q=80&w=200&auto=format&fit=crop", coverImageUrl: "https://images.unsplash.com/photo-1540914124281-342587941389?q=80&w=1200&auto=format&fit=crop", priceLevel: 2, website: "https://example.com/vegan-delight", ownerId: null },
      { name: "Mediterraneo", description: "Mediterranean cuisine with fresh ingredients.", capacity: 80, address: "159 Olive Grove", phone: "5550110", logoUrl: "https://images.unsplash.com/photo-1540189549336-e6e99c3679fe?q=80&w=200&auto=format&fit=crop", coverImageUrl: "https://images.unsplash.com/photo-1498837167922-ddd27525d352?q=80&w=1200&auto=format&fit=crop", priceLevel: 2, website: "https://example.com/mediterraneo", ownerId: null },
    ],
  });

  const restaurants = await prisma.restaurant.findMany();

  // --- Restaurant translations (el only; English stays canonical on Restaurant.description) ---
  const elDescriptions: Record<string, string> = {
    "Ocean View Taverna": "Φρέσκα θαλασσινά με υπέροχη θέα στη θάλασσα.",
    "Mountain Grill": "Παραδοσιακή ψησταριά στα βουνά.",
    "Urban Bistro": "Μοντέρνα κουζίνα στο κέντρο της πόλης.",
    "Garden Café": "Ζεστή καφετέρια με υπαίθρια καθίσματα σε έναν καταπράσινο κήπο.",
    "Sunset Deli": "Χαλαρό deli με σάντουιτς και φρέσκιες σαλάτες.",
    "The Steakhouse": "Εκλεκτές μπριζόλες ψημένες στην εντέλεια.",
    "Pasta Palace": "Χειροποίητα ζυμαρικά και ιταλικά κλασικά πιάτα.",
    "Sushi Corner": "Φρέσκο σούσι και ιαπωνικές λιχουδιές.",
    "Vegan Delight": "Μενού 100% φυτικής βάσης με υγιεινές επιλογές.",
    "Mediterraneo": "Μεσογειακή κουζίνα με φρέσκα υλικά.",
  };

  const translationData = restaurants.flatMap((restaurant) => {
    const description = elDescriptions[restaurant.name];
    return description
      ? [{ restaurantId: restaurant.id, locale: "el", description }]
      : [];
  });

  await prisma.restaurantTranslation.createMany({ data: translationData });

  // --- Tags ---
  await prisma.tag.createMany({
    data: [
      ...CUISINE_KEYS.map((key) => ({ key, category: TagCategory.cuisine })),
      ...FEATURE_KEYS.map((key) => ({ key, category: TagCategory.feature })),
    ],
  });

  const tags = await prisma.tag.findMany();
  const tagIdByKey = new Map(tags.map((tag) => [tag.key, tag.id]));

  const restaurantTagData = restaurants.flatMap((restaurant) =>
    (TAGS_BY_RESTAURANT[restaurant.name] ?? []).map((key) => ({
      restaurantId: restaurant.id,
      tagId: tagIdByKey.get(key)!,
    }))
  );

  await prisma.restaurantTag.createMany({ data: restaurantTagData });

  // --- Reservations ---
  const random = <T>(arr: T[]): T => arr[Math.floor(Math.random() * arr.length)];

  const reservationData = Array.from({ length: 10 }, () => {
    const { scheduledAt, inPast } = getRandomScheduledAt();
    return {
      scheduledAt,
      people: Math.floor(Math.random() * 10) + 2,
      status: inPast
        ? Math.random() < 0.6
          ? ReservationStatus.completed
          : ReservationStatus.no_show
        : ReservationStatus.active,
      customerId: random(customers).id,
      restaurantId: random(restaurants).id,
    };
  });

  await prisma.reservation.createMany({ data: reservationData });

  console.log("[LOG] seed.main: Database seeded successfully");
}

main()
  .catch((err) => {
    console.error("[LOG] seed.main:", err instanceof Error ? err.stack : err);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
