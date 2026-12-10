-- Opt-out list for product and event email, shared by the /unsubscribe page
-- and the List-Unsubscribe one-click POST.
CREATE TABLE "EmailUnsubscribe" (
    "email" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EmailUnsubscribe_pkey" PRIMARY KEY ("email")
);
