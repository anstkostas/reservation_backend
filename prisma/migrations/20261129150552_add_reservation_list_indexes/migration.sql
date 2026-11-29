-- CreateIndex
CREATE INDEX "Reservations_restaurantId_scheduledAt_id_idx" ON "Reservations"("restaurantId", "scheduledAt", "id");

-- CreateIndex
CREATE INDEX "Reservations_customerId_scheduledAt_id_idx" ON "Reservations"("customerId", "scheduledAt", "id");

