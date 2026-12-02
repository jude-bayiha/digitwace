import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import type { Request, Response } from 'express';
import { AccountService } from './account.service';
import { ApiError } from './errors';

export interface AccountRequest extends Request {
  userId: string;
}

export function bearerToken(authorization: string | undefined) {
  const token = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(authorization ?? '')?.[1];
  if (token && Buffer.from(token, 'base64url').toString('base64url') === token) return token;
  return undefined;
}

@Injectable()
export class AccountGuard implements CanActivate {
  constructor(private readonly accounts: AccountService) {}

  async canActivate(context: ExecutionContext) {
    const http = context.switchToHttp();
    const request = http.getRequest<AccountRequest>();
    const token = bearerToken(request.headers.authorization);
    const account = token ? await this.accounts.identify(token) : null;
    if (!account) {
      http.getResponse<Response>().setHeader('WWW-Authenticate', 'Bearer');
      throw new ApiError(401, 'UNAUTHORIZED', 'A valid bearer token is required');
    }

    request.userId = account.id;
    return true;
  }
}
