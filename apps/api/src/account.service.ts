import { createHash, randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { Database } from './database';
import { ApiError } from './errors';

@Injectable()
export class AccountService {
  constructor(private readonly database: Database) {}

  async create(balance: bigint) {
    const token = randomBytes(32).toString('base64url');
    const account = await this.database.user.create({
      data: { balance, tokenHash: this.tokenHash(token) },
      select: { id: true, balance: true },
    });
    return { id: account.id, balance: account.balance.toString(), currency: 'XAF', token };
  }

  identify(token: string) {
    return this.database.user.findUnique({
      where: { tokenHash: this.tokenHash(token) },
      select: { id: true },
    });
  }

  async balance(userId: string) {
    const account = await this.database.user.findUnique({
      where: { id: userId },
      select: { balance: true },
    });
    if (!account) throw new ApiError(404, 'USER_NOT_FOUND', 'User not found');
    return { userId, balance: account.balance.toString(), currency: 'XAF' };
  }

  private tokenHash(token: string) {
    return createHash('sha256').update(token).digest('hex');
  }
}
