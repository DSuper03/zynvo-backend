CREATE TABLE "EventRegistrationReminder" (
  "userId" TEXT NOT NULL,
  "eventId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "notifiedAt" TIMESTAMP(3),
  CONSTRAINT "EventRegistrationReminder_pkey" PRIMARY KEY ("userId", "eventId"),
  CONSTRAINT "EventRegistrationReminder_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "EventRegistrationReminder_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "event"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "EventRegistrationReminder_eventId_notifiedAt_idx" ON "EventRegistrationReminder"("eventId", "notifiedAt");
CREATE INDEX "EventRegistrationReminder_notifiedAt_idx" ON "EventRegistrationReminder"("notifiedAt");
