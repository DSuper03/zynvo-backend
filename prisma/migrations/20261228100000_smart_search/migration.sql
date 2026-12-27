-- Typo-tolerant and meaning-based search, and recommendations.
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE "SearchEmbedding" (
    "kind" TEXT NOT NULL,
    "refId" TEXT NOT NULL,
    "hash" TEXT NOT NULL,
    "embedding" vector(1024) NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SearchEmbedding_pkey" PRIMARY KEY ("kind", "refId")
);
