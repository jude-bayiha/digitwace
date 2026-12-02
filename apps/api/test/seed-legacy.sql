INSERT INTO "User" (id, "tokenHash", balance)
VALUES ('00000000-0000-4000-8000-000000000001', encode(sha256(convert_to(repeat('d', 42) || 'A', 'UTF8')), 'hex'), 8000);

INSERT INTO "Payment" (reference, "userId", "idempotencyKey", amount, status)
VALUES ('00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000001', 'legacy-payment', 2000, 'SUCCEEDED');
