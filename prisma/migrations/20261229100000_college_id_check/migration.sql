CREATE TABLE "CollegeIdCheck" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "collegeName" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CollegeIdCheck_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "CollegeIdCheck_userId_createdAt_idx" ON "CollegeIdCheck"("userId", "createdAt");
CREATE INDEX "CollegeIdCheck_createdAt_idx" ON "CollegeIdCheck"("createdAt");

ALTER TABLE "CollegeIdCheck" ADD CONSTRAINT "CollegeIdCheck_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
