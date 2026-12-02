import { Injectable } from '@nestjs/common';
import { Database } from './database';
import { ApiError } from './errors';
import { PaymentStatus, Prisma } from './generated/prisma/client';
import type { Payment } from './generated/prisma/client';

export function paymentView(payment: Payment) {
  return {
    reference: payment.reference,
    userId: payment.userId,
    amount: payment.amount.toString(),
    currency: 'XAF',
    status: payment.status,
    createdAt: payment.createdAt.toISOString(),
  };
}

@Injectable()
export class PaymentService {
  constructor(private readonly database: Database) {}

  pay(userId: string, amount: bigint, idempotencyKey: string) {
    const operation = async (tx: Prisma.TransactionClient) => {
      // Lock the account before reading either its balance or the idempotency record.
      const [account] = await tx.$queryRaw<{ balance: bigint }[]>`
        SELECT balance FROM "User" WHERE id = ${userId}::uuid FOR UPDATE
      `;
      if (!account) throw new ApiError(404, 'USER_NOT_FOUND', 'User not found');

      const existing = await tx.payment.findUnique({
        where: { userId_idempotencyKey: { userId, idempotencyKey } },
      });
      if (existing) {
        if (existing.amount !== amount) {
          throw new ApiError(409, 'IDEMPOTENCY_CONFLICT', 'This key already identifies a different amount');
        }
        return { payment: existing, replayed: true };
      }

      const canDebit = account.balance >= amount;
      if (canDebit) {
        await tx.user.update({
          where: { id: userId },
          data: { balance: { decrement: amount } },
          select: { id: true },
        });
      }

      const payment = await tx.payment.create({
        data: {
          userId,
          idempotencyKey,
          amount,
          status: canDebit ? PaymentStatus.SUCCEEDED : PaymentStatus.REJECTED,
        },
      });
      return { payment, replayed: false };
    };

    return this.database.$transaction(operation, {
      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
    });
  }

  async detail(userId: string, reference: string) {
    const payment = await this.database.payment.findUnique({ where: { userId, reference } });
    if (!payment) throw new ApiError(404, 'PAYMENT_NOT_FOUND', 'Payment not found');
    return paymentView(payment);
  }

  async history(userId: string, limit: number, cursor?: string) {
    const position = cursor
      ? await this.database.payment.findUnique({
          where: { userId, reference: cursor },
          select: { createdAt: true, reference: true },
        })
      : null;
    if (cursor && !position) throw new ApiError(404, 'PAYMENT_NOT_FOUND', 'Payment cursor not found');

    const rows = await this.database.payment.findMany({
      where: {
        userId,
        ...(position && {
          OR: [
            { createdAt: { lt: position.createdAt } },
            { createdAt: position.createdAt, reference: { lt: position.reference } },
          ],
        }),
      },
      orderBy: [{ createdAt: 'desc' }, { reference: 'desc' }],
      take: limit + 1,
    });
    return {
      payments: rows.slice(0, limit).map(paymentView),
      nextCursor: rows.length > limit ? rows[limit - 1].reference : null,
    };
  }
}
