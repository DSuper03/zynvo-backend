ALTER TABLE "event" ADD COLUMN "autoApproveSameCollege" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "userEvents" ADD COLUMN "approvalSource" TEXT, ADD COLUMN "eventRating" INTEGER;
ALTER TABLE "userEvents" ADD CONSTRAINT "userEvents_eventRating_range" CHECK ("eventRating" BETWEEN 1 AND 10);
