import { Logger } from '@nestjs/common';
import { createApp } from './bootstrap';

async function start() {
  const app = await createApp();
  const shutdown = () => {
    process.off('SIGTERM', shutdown);
    process.off('SIGINT', shutdown);
    void app.close().catch(() => {
      new Logger('Bootstrap').error('Application shutdown failed');
      process.exitCode = 1;
    });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  await app.listen(Number(process.env.PORT ?? 3000), '0.0.0.0');
}

void start();
