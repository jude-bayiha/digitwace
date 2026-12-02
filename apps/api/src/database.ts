import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { ApiError } from './errors';
import { Prisma, PrismaClient } from './generated/prisma/client';

@Injectable()
export class Database extends PrismaClient implements OnModuleDestroy {
  private readonly requireSyncReplica: boolean;

  constructor() {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error('DATABASE_URL is required');
    const poolSize = Number(process.env.DATABASE_POOL_SIZE ?? 10);
    if (!Number.isSafeInteger(poolSize) || poolSize < 1 || poolSize > 1000) {
      throw new Error('DATABASE_POOL_SIZE must be an integer between 1 and 1000');
    }
    const replication = process.env.REQUIRE_SYNC_REPLICA ?? 'false';
    if (!['true', 'false'].includes(replication)) throw new Error('Invalid REQUIRE_SYNC_REPLICA setting');
    super({ adapter: new PrismaPg({ connectionString, max: poolSize, connectionTimeoutMillis: 3_000 }) });
    this.requireSyncReplica = replication === 'true';
  }

  async requireWriter(client: Prisma.TransactionClient = this) {
    const [role] = await client.$queryRaw<{ writable: boolean }[]>`
      SELECT NOT pg_is_in_recovery() AND current_setting('transaction_read_only') = 'off'
        AND (NOT ${this.requireSyncReplica}::boolean OR (
          current_setting('synchronous_commit') = 'remote_apply'
          AND EXISTS (SELECT FROM pg_stat_replication WHERE state = 'streaming' AND replay_lsn IS NOT NULL AND sync_state IN ('sync', 'quorum'))
        )) AS writable
    `;
    if (!role?.writable) throw new ApiError(503, 'WRITER_UNAVAILABLE', 'Writable database required');
  }

  writeOnPrimary<T>(write: (tx: Prisma.TransactionClient) => Promise<T>) {
    return this.$transaction(async tx => {
      await this.requireWriter(tx);
      return write(tx);
    });
  }

  readFromWriter<T>(read: (tx: Prisma.TransactionClient) => Promise<T>) {
    return this.$transaction(async tx => {
      await this.requireWriter(tx);
      return read(tx);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}
