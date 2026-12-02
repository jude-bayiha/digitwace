BEGIN;

SET LOCAL lock_timeout = '3s';
ALTER TABLE "User" ADD COLUMN "creationBalance" BIGINT;

COMMIT;
