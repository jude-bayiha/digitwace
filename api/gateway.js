const { createApp } = require('../apps/api/dist/bootstrap.js');

let initialization;

async function createHandler() {
  const app = await createApp('/api');
  await app.init();
  return app.getHttpAdapter().getInstance();
}

module.exports = async (request, response) => {
  initialization ??= createHandler().catch(error => {
    initialization = undefined;
    throw error;
  });
  const handler = await initialization;
  const url = new URL(request.url, 'http://localhost');
  const rewrittenPath = url.searchParams.get('__digitwace_path');
  url.searchParams.delete('__digitwace_path');
  const originalPath = url.pathname.replace(/^\/api(?=\/|$)/, '');
  url.pathname = originalPath === '/gateway' && rewrittenPath ? '/' + rewrittenPath : originalPath || '/';
  request.url = url.pathname + url.search;
  return handler(request, response);
};
