import { toRequestHandler } from '@jrposada/server-api/to-request-handler';

import { appVersion } from '../../../infrastructure/app-version.ts';

const handler = toRequestHandler(async () => {
  return {
    statusCode: 200,
    body: { success: true, data: appVersion },
  };
});

export { handler };
