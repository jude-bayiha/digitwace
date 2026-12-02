import {
  Body, Controller, Get, Headers, Param, ParseUUIDPipe, Post, Query, Req, Res, UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { AccountGuard, bearerToken } from './account.guard';
import type { AccountRequest } from './account.guard';
import { AccountService } from './account.service';
import { ApiError } from './errors';
import { PaymentStatus } from './generated/prisma/client';
import { idempotencyKey, initialBalance, pageSize, paymentAmount, singleField } from './input';
import { PaymentService, paymentView } from './payment.service';

const uuid = new ParseUUIDPipe({ version: '4' });
const optionalUuid = new ParseUUIDPipe({ version: '4', optional: true });
type ApiResponse = Response<unknown, { publicPrefix: string }>;

@Controller('v1')
export class ApiController {
  constructor(
    private readonly accounts: AccountService,
    private readonly payments: PaymentService,
  ) {}

  @Post('users')
  async createUser(
    @Body() body: unknown,
    @Headers('authorization') authorization: string | undefined,
    @Res({ passthrough: true }) response: ApiResponse,
  ) {
    const balance = initialBalance(singleField(body, 'initialBalance'));
    let account;
    if (authorization === undefined) {
      account = await this.accounts.create(balance);
    } else {
      const token = bearerToken(authorization);
      if (!token) throw new ApiError(400, 'INVALID_CREATION_TOKEN', 'A canonical 32-byte bearer token is required');
      const result = await this.accounts.createOrReplay(balance, token);
      if (result.replayed) response.status(200);
      account = result.account;
    }
    response.location(`${response.locals.publicPrefix}/v1/users/${account.id}/balance`);
    return account;
  }

  @Post('users/replayable')
  createReplayable(@Body() body: unknown, @Headers('authorization') authorization: string | undefined,
    @Res({ passthrough: true }) response: ApiResponse) {
    if (!authorization) throw new ApiError(400, 'INVALID_CREATION_TOKEN', 'Bearer token required');
    return this.createUser(body, authorization, response);
  }

  @Get('users/:userId/wallet')
  @UseGuards(AccountGuard)
  wallet(@Param('userId', uuid) userId: string, @Req() request: AccountRequest, @Query('limit') limit?: string) {
    return this.payments.wallet(this.ownedAccount(userId, request), pageSize(limit));
  }

  @Get('users/:userId/balance')
  @UseGuards(AccountGuard)
  getBalance(@Param('userId', uuid) userId: string, @Req() request: AccountRequest) {
    return this.accounts.balance(this.ownedAccount(userId, request));
  }

  @Post('users/:userId/payments')
  @UseGuards(AccountGuard)
  async createPayment(
    @Param('userId', uuid) userId: string,
    @Req() request: AccountRequest,
    @Headers('idempotency-key') key: unknown,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: ApiResponse,
  ) {
    const owner = this.ownedAccount(userId, request);
    const amount = paymentAmount(singleField(body, 'amount'));
    const result = await this.payments.pay(owner, amount, idempotencyKey(key));
    const payment = paymentView(result.payment);
    response.location(`${response.locals.publicPrefix}/v1/payments/${payment.reference}`);
    if (payment.status === PaymentStatus.REJECTED) {
      response.status(422);
      return { error: { code: 'INSUFFICIENT_FUNDS', message: 'Available balance is too low' }, payment };
    }
    response.status(result.replayed ? 200 : 201);
    return payment;
  }

  @Get('users/:userId/payments')
  @UseGuards(AccountGuard)
  getHistory(
    @Param('userId', uuid) userId: string,
    @Req() request: AccountRequest,
    @Query('limit') limit: unknown,
    @Query('cursor', optionalUuid) cursor?: string,
  ) {
    return this.payments.history(this.ownedAccount(userId, request), pageSize(limit), cursor);
  }

  @Get('payments/:reference')
  @UseGuards(AccountGuard)
  getPayment(@Param('reference', uuid) reference: string, @Req() request: AccountRequest) {
    return this.payments.detail(request.userId, reference);
  }

  private ownedAccount(userId: string, request: AccountRequest) {
    if (request.userId !== userId.toLowerCase()) {
      throw new ApiError(404, 'USER_NOT_FOUND', 'User not found');
    }
    return request.userId;
  }
}
