-- Events can be created ahead of time and go live later. While "publishAt" is
-- in the future only the organisers see the event; the every-minute cron
-- clears it and sends the "new event" alerts when the time comes.
ALTER TABLE "event" ADD COLUMN "publishAt" TIMESTAMP(3);
CREATE INDEX "event_publishAt_idx" ON "event"("publishAt");
