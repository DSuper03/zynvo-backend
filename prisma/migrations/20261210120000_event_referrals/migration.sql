CREATE TABLE "EventReferralCampaign" (
    "eventId" TEXT NOT NULL PRIMARY KEY REFERENCES "event"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "enabled" BOOLEAN NOT NULL DEFAULT true
);

CREATE TABLE "EventReferralLink" (
    "eventId" TEXT NOT NULL REFERENCES "EventReferralCampaign"("eventId") ON DELETE CASCADE ON UPDATE CASCADE,
    "referrerId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "code" TEXT NOT NULL,
    CONSTRAINT "EventReferralLink_pkey" PRIMARY KEY ("eventId", "referrerId")
);

CREATE UNIQUE INDEX "EventReferralLink_code_key" ON "EventReferralLink"("code");
CREATE INDEX "EventReferralLink_referrerId_idx" ON "EventReferralLink"("referrerId");

CREATE TABLE "EventReferralAttribution" (
    "eventId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "referrerId" TEXT NOT NULL,
    CONSTRAINT "EventReferralAttribution_pkey" PRIMARY KEY ("userId", "eventId"),
    CONSTRAINT "EventReferralAttribution_no_self" CHECK ("userId" <> "referrerId"),
    CONSTRAINT "EventReferralAttribution_userId_eventId_fkey" FOREIGN KEY ("userId", "eventId")
        REFERENCES "userEvents"("userId", "eventId") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "EventReferralAttribution_eventId_referrerId_fkey" FOREIGN KEY ("eventId", "referrerId")
        REFERENCES "EventReferralLink"("eventId", "referrerId") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "EventReferralAttribution_eventId_referrerId_idx"
    ON "EventReferralAttribution"("eventId", "referrerId");
