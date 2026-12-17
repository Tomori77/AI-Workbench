-- Enable pgvector for future embedding storage.
-- V0.1 intentionally creates no business tables; see packages/database/src/schema/index.ts.
CREATE EXTENSION IF NOT EXISTS vector;
