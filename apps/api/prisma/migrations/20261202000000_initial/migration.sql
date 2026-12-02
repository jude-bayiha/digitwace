BEGIN;

CREATE TYPE "PaymentStatus" AS ENUM ('SUCCEEDED', 'REJECTED');

CREATE TABLE "User" (
    "id" UUID NOT NULL PRIMARY KEY,
    "tokenHash" CHAR(64) NOT NULL UNIQUE,
    "balance" BIGINT NOT NULL,
    CONSTRAINT "User_balance_nonnegative" CHECK ("balance" >= 0)
);

CREATE TABLE "Payment" (
    "reference" UUID NOT NULL PRIMARY KEY,
    "userId" UUID NOT NULL,
    "idempotencyKey" VARCHAR(128) NOT NULL,
    "amount" BIGINT NOT NULL,
    "status" "PaymentStatus" NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Payment_amount_positive" CHECK ("amount" > 0),
    CONSTRAINT "Payment_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "Payment_userId_idempotencyKey_key" ON "Payment"("userId", "idempotencyKey");
CREATE INDEX "Payment_userId_createdAt_reference_idx" ON "Payment"("userId", "createdAt" DESC, "reference" DESC);

COMMIT;
