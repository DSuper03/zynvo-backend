-- Reverse PR #143 without rewriting applied migration history.
ALTER TABLE "Offer" ALTER COLUMN "redemptionLink" DROP NOT NULL;
ALTER TABLE "event" DROP COLUMN "desiredSponsors";
