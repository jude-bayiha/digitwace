const { createServer } = require('node:http');

const handler = require('/app/api/gateway.js');
createServer((request, response) => {
  if (!request.url.startsWith('/api/')) return response.writeHead(404).end();
  void handler(request, response).catch(() => {
    response.writeHead(500).end();
  });
}).listen(3000, '0.0.0.0');
