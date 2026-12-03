CREATE TABLE "EventCoHost" (
  "eventId" TEXT NOT NULL REFERENCES "event"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "userId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  PRIMARY KEY ("eventId", "userId")
);
CREATE INDEX "EventCoHost_userId_idx" ON "EventCoHost"("userId");
