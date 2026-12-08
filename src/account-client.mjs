import { createNewApiClient, isAnyRouterPat, NewApiError, safeNewApiMessage, usesAnyRouterSignIn } from './newapi.mjs';
import { createSub2ApiClient, safeSub2ApiMessage, Sub2ApiError } from './sub2api.mjs';

export function accountCapabilities(account) {
  return {
    balance: true,
    calendar: account.siteType === 'newapi' && (!usesAnyRouterSignIn(account) || isAnyRouterPat(account)),
  };
}

export function accountErrorCode(error) {
  return error instanceof NewApiError || error instanceof Sub2ApiError ? error.code : null;
}

export function safeAccountMessage(error, account) {
  return account.siteType === 'sub2api' ? safeSub2ApiMessage(error) : safeNewApiMessage(error);
}

export function createAccountClient({ fetchImpl, now } = {}) {
  const newApi = createNewApiClient({ fetchImpl, now });
  const sub2api = createSub2ApiClient({ fetchImpl, now });
  const clientFor = account => account.siteType === 'sub2api' ? sub2api : newApi;
  return {
    balance: account => clientFor(account).balance(account),
    checkin: (account, options) => clientFor(account).checkin(account, options),
    authoritativeCheckinDay: true,
  };
}
