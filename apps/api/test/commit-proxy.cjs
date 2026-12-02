const { createServer: httpServer } = require('node:http');
const { connect, createServer } = require('node:net');

// PostgreSQL plaintext server frames in the disposable Compose network only.
// Hold complete frames so an acknowledgment split across packets is dropped as well.
const insert = Buffer.from('INSERT 0 1\0');
const commit = Buffer.from('COMMIT\0');
let state = 'idle';

createServer(client => {
  const upstream = connect(5432, 'database');
  let inserted = false;
  let buffered = Buffer.alloc(0);
  const close = () => {
    upstream.destroy();
    client.destroy();
  };
  upstream.on('error', close).on('close', close);
  client.on('error', close).on('close', close).pipe(upstream);
  upstream.on('data', data => {
    buffered = Buffer.concat([buffered, data]);
    while (buffered.length >= 5) {
      const size = buffered.readUInt32BE(1) + 1;
      if (size < 5 || size > 1024 * 1024) return close();
      if (buffered.length < size) return;
      const frame = buffered.subarray(0, size);
      buffered = buffered.subarray(size);
      if (frame[0] === 67) {
        const tag = frame.subarray(5);
        if (tag.equals(insert)) inserted = true;
        if (state === 'armed' && inserted && tag.equals(commit)) {
          state = 'dropped';
          return close();
        }
        if (tag.equals(commit) || tag.equals(Buffer.from('ROLLBACK\0'))) inserted = false;
      }
      client.write(frame);
    }
  });
}).listen(5432, '0.0.0.0');

httpServer((request, response) => {
  if (request.method === 'POST' && state !== 'armed') state = 'armed';
  response.end(state);
}).listen(3001, '0.0.0.0');
