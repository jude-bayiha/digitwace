import { Module } from '@nestjs/common';
import { AccountGuard } from './account.guard';
import { AccountService } from './account.service';
import { ApiController } from './api.controller';
import { Database } from './database';
import { HealthController } from './health.controller';
import { PaymentService } from './payment.service';

@Module({
  controllers: [HealthController, ApiController],
  providers: [Database, AccountGuard, AccountService, PaymentService],
})
export class AppModule {}
