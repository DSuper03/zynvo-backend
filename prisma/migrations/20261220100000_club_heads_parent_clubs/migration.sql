-- CreateEnum
CREATE TYPE "ClubLinkStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED');

-- AlterTable
ALTER TABLE "clubs" ADD COLUMN     "parentClubId" TEXT;

-- CreateTable
CREATE TABLE "ClubHead" (
    "id" TEXT NOT NULL,
    "clubId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "title" TEXT NOT NULL DEFAULT 'Club Head',
    "addedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ClubHead_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ClubLinkRequest" (
    "id" TEXT NOT NULL,
    "childClubId" TEXT NOT NULL,
    "parentClubId" TEXT NOT NULL,
    "requestedById" TEXT NOT NULL,
    "status" "ClubLinkStatus" NOT NULL DEFAULT 'PENDING',
    "decidedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedAt" TIMESTAMP(3),

    CONSTRAINT "ClubLinkRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ClubHead_userId_idx" ON "ClubHead"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "ClubHead_clubId_userId_key" ON "ClubHead"("clubId", "userId");

-- CreateIndex
CREATE INDEX "ClubLinkRequest_parentClubId_status_idx" ON "ClubLinkRequest"("parentClubId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "ClubLinkRequest_childClubId_pending_key" ON "ClubLinkRequest"("childClubId") WHERE (status = 'PENDING');

-- CreateIndex
CREATE INDEX "clubs_parentClubId_idx" ON "clubs"("parentClubId");

-- AddForeignKey
ALTER TABLE "clubs" ADD CONSTRAINT "clubs_parentClubId_fkey" FOREIGN KEY ("parentClubId") REFERENCES "clubs"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClubHead" ADD CONSTRAINT "ClubHead_clubId_fkey" FOREIGN KEY ("clubId") REFERENCES "clubs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClubHead" ADD CONSTRAINT "ClubHead_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClubHead" ADD CONSTRAINT "ClubHead_addedById_fkey" FOREIGN KEY ("addedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClubLinkRequest" ADD CONSTRAINT "ClubLinkRequest_childClubId_fkey" FOREIGN KEY ("childClubId") REFERENCES "clubs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClubLinkRequest" ADD CONSTRAINT "ClubLinkRequest_parentClubId_fkey" FOREIGN KEY ("parentClubId") REFERENCES "clubs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClubLinkRequest" ADD CONSTRAINT "ClubLinkRequest_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- A club cannot be listed under itself.
ALTER TABLE "clubs" ADD CONSTRAINT "clubs_parent_not_self" CHECK ("parentClubId" IS NULL OR "parentClubId" <> "id");

-- Every existing founder becomes the club's first head. Founder emails are
-- matched case-insensitively; an exact-case match wins if two accounts differ
-- only by case. Clubs whose founder has no account are left without a row and
-- are still treated as headed by founderEmail in the API.
INSERT INTO "ClubHead" ("id", "clubId", "userId", "title")
SELECT DISTINCT ON (c."id") gen_random_uuid()::text, c."id", u."id", 'Club Head'
FROM "clubs" c
JOIN "User" u ON lower(u."email") = lower(c."founderEmail")
WHERE c."founderEmail" IS NOT NULL AND c."founderEmail" <> 'none'
ORDER BY c."id", (u."email" = c."founderEmail") DESC, u."createdAt" ASC
ON CONFLICT ("clubId", "userId") DO NOTHING;
