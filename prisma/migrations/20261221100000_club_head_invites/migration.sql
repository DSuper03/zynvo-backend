-- CreateTable
CREATE TABLE "ClubHeadInvite" (
    "id" TEXT NOT NULL,
    "clubId" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "title" TEXT NOT NULL DEFAULT 'Club Head',
    "makeFounder" BOOLEAN NOT NULL DEFAULT false,
    "replacesUserId" TEXT,
    "invitedById" TEXT NOT NULL,
    "status" "CoreInviteStatus" NOT NULL DEFAULT 'PENDING',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ClubHeadInvite_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ClubHeadInvite_email_status_idx" ON "ClubHeadInvite"("email", "status");

-- At most one pending head invite per (club, email).
CREATE UNIQUE INDEX "ClubHeadInvite_clubId_email_pending_key" ON "ClubHeadInvite"("clubId", "email") WHERE (status = 'PENDING');

-- AddForeignKey
ALTER TABLE "ClubHeadInvite" ADD CONSTRAINT "ClubHeadInvite_clubId_fkey" FOREIGN KEY ("clubId") REFERENCES "clubs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClubHeadInvite" ADD CONSTRAINT "ClubHeadInvite_invitedById_fkey" FOREIGN KEY ("invitedById") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
