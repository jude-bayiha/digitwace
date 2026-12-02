const { cp, lstat, mkdir, readlink, symlink, writeFile } = require('node:fs/promises');
const { dirname, join, resolve } = require('node:path');
const { nodeFileTrace } = require('@vercel/nft');
const { routes, regions } = require('../vercel.json');

const output = resolve(process.argv[2]);
const entry = 'api/gateway.js';

async function build() {
  const fn = join(output, 'functions/api/gateway.func');
  await mkdir(fn, { recursive: true });
  const { fileList } = await nodeFileTrace([entry], {
    base: process.cwd(),
    ignore: file => /(?:^|\/)\.env[^/]*(?:\/|$)|^\.(?:artifacts|vercel)\//.test(file),
  });
  for (const file of fileList) {
    const dest = join(fn, file);
    await mkdir(dirname(dest), { recursive: true });
    if ((await lstat(file)).isSymbolicLink()) {
      await symlink(await readlink(file), dest);
    } else {
      await cp(file, dest);
    }
  }

  await cp('apps/web/dist', join(output, 'static'), { recursive: true });
  await writeFile(join(output, 'config.json'), JSON.stringify({ version: 3, routes }, null, 2));
  await writeFile(join(fn, '.vc-config.json'), JSON.stringify({
    runtime: 'nodejs22.x',
    handler: entry,
    launcherType: 'Nodejs',
    regions,
  }, null, 2));
}

void build().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
