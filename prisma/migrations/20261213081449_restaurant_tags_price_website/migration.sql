-- CreateEnum
CREATE TYPE "TagCategory" AS ENUM ('cuisine', 'feature');

-- AlterTable
ALTER TABLE "Restaurants" ADD COLUMN     "priceLevel" INTEGER,
ADD COLUMN     "website" VARCHAR(255);

-- CreateTable
CREATE TABLE "tags" (
    "id" UUID NOT NULL,
    "key" VARCHAR(50) NOT NULL,
    "category" "TagCategory" NOT NULL,

    CONSTRAINT "tags_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "restaurant_tags" (
    "restaurantId" UUID NOT NULL,
    "tagId" UUID NOT NULL,

    CONSTRAINT "restaurant_tags_pkey" PRIMARY KEY ("restaurantId","tagId")
);

-- CreateIndex
CREATE UNIQUE INDEX "tags_key_key" ON "tags"("key");

-- CreateIndex
CREATE INDEX "restaurant_tags_tagId_idx" ON "restaurant_tags"("tagId");

-- AddForeignKey
ALTER TABLE "restaurant_tags" ADD CONSTRAINT "restaurant_tags_restaurantId_fkey" FOREIGN KEY ("restaurantId") REFERENCES "Restaurants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "restaurant_tags" ADD CONSTRAINT "restaurant_tags_tagId_fkey" FOREIGN KEY ("tagId") REFERENCES "tags"("id") ON DELETE CASCADE ON UPDATE CASCADE;
