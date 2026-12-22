CREATE TABLE "EventLivestream" (
 "eventId" TEXT NOT NULL REFERENCES "event"("id") ON DELETE CASCADE ON UPDATE CASCADE,
 slot TEXT NOT NULL DEFAULT 'main', title TEXT NOT NULL, "videoId" TEXT NOT NULL,
 "startsAt" TIMESTAMPTZ(3) NOT NULL, restricted BOOLEAN NOT NULL,
 "notify" BOOLEAN NOT NULL, "reminderMinutes" INTEGER NOT NULL DEFAULT 60 CHECK ("reminderMinutes" IN (0,60,120)), cancelled BOOLEAN NOT NULL DEFAULT false,
 revision INTEGER NOT NULL DEFAULT 1, PRIMARY KEY ("eventId", slot)
);
CREATE INDEX "EventLivestream_startsAt_idx" ON "EventLivestream"("startsAt");
CREATE TABLE "StreamDelivery" (
 "eventId" TEXT NOT NULL, slot TEXT NOT NULL, "userId" TEXT NOT NULL,
 revision INTEGER NOT NULL, kind TEXT NOT NULL, "claimedAt" TIMESTAMPTZ(3) NOT NULL,
 "appSent" BOOLEAN NOT NULL DEFAULT false, sent BOOLEAN NOT NULL DEFAULT false,
 PRIMARY KEY ("eventId", slot, "userId", revision, kind),
 FOREIGN KEY ("eventId", slot) REFERENCES "EventLivestream"("eventId", slot) ON DELETE CASCADE ON UPDATE CASCADE
);
