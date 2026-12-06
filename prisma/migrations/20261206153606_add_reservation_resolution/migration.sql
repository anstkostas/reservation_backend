-- CreateEnum
CREATE TYPE "ResolvedBy" AS ENUM ('owner', 'system');

-- AlterTable
ALTER TABLE "Reservations" ADD COLUMN     "resolvedAt" TIMESTAMP(3),
ADD COLUMN     "resolvedBy" "ResolvedBy";
