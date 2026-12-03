CREATE TABLE "ClubFollow" (
  "userId" TEXT NOT NULL,
  "clubId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ClubFollow_pkey" PRIMARY KEY ("userId", "clubId"),
  CONSTRAINT "ClubFollow_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "ClubFollow_clubId_fkey" FOREIGN KEY ("clubId") REFERENCES "clubs"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "ClubFollow_clubId_idx" ON "ClubFollow"("clubId");
-- Old area approvals did not authorize a city-wide broadcast. Return pending
-- picks to Telegram for explicit approval of the new audience.
UPDATE "CuratedKolkataEvent" SET "reviewedAt" = NULL, "reviewMessageId" = NULL,
  "notifyDay" = NULL, "alertArea" = NULL
WHERE "notifyDay" IS NOT NULL AND "claimedAt" IS NULL;
