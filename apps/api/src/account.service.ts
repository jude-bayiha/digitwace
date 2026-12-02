import { createHash, randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { Database } from './database';
import { ApiError } from './errors';

@Injectable()
export class AccountService {
  constructor(private readonly database: Database) {}

  async create(balance: bigint) {
    const token = randomBytes(32).toString('base64url');
    const account = await this.database.writeOnPrimary(tx => tx.user.create({
      data: { balance, tokenHash: this.tokenHash(token) },
      select: { id: true, balance: true },
    }));
    return { id: account.id, balance: account.balance.toString(), currency: 'XAF', token };
  }

  async createOrReplay(balance: bigint, token: string) {
    const tokenHash = this.tokenHash(token);
    return this.database.writeOnPrimary(async tx => {
      const created = await tx.user.createMany({
        data: { balance, creationBalance: balance, tokenHash },
        skipDuplicates: true,
      });
      // The replay also commits a row lock so synchronous replication acknowledges its WAL.
      const [account] = await tx.$queryRaw<{ id: string; creationBalance: bigint | null }[]>`
        SELECT id, "creationBalance" FROM "User" WHERE "tokenHash" = ${tokenHash} FOR UPDATE
      `;
      if (account.creationBalance !== balance) {
        throw new ApiError(409, 'ACCOUNT_CREATION_CONFLICT', 'This token cannot initialize an account with this balance');
      }
      return {
        account: { id: account.id, balance: balance.toString(), currency: 'XAF', token },
        replayed: created.count === 0,
      };
    });
  }

  identify(token: string) {
    return this.database.readFromWriter(tx => tx.user.findUnique({
      where: { tokenHash: this.tokenHash(token) },
      select: { id: true },
    }));
  }

  async balance(userId: string) {
    const account = await this.database.readFromWriter(tx => tx.user.findUnique({
      where: { id: userId },
      select: { balance: true },
    }));
    if (!account) throw new ApiError(404, 'USER_NOT_FOUND', 'User not found');
    return { userId, balance: account.balance.toString(), currency: 'XAF' };
  }

  private tokenHash(token: string) {
    return createHash('sha256').update(token).digest('hex');
  }
}
