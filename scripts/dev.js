'use strict';
// Run all three services locally without Docker: `npm run dev`.
// Tracing exports to http://localhost:4318; start Jaeger with
//   docker compose up -d jaeger mailpit
// or set OTEL_SDK_DISABLED=true to run without it.
const { spawn } = require('node:child_process');
const path = require('node:path');

const services = [
  { name: 'price-service', color: 35 },
  { name: 'volume-service', color: 36 },
  { name: 'file-service', color: 32 },
  { name: 'stock-facade', color: 33 },
];

const children = services.map(({ name, color }) => {
  const child = spawn(process.execPath, ['src/index.js'], {
    cwd: path.join(__dirname, '..', 'services', name),
    env: process.env,
  });
  const prefix = `\x1b[${color}m${name.padEnd(15)}\x1b[0m| `;
  const pipe = (stream, out) => {
    let buf = '';
    stream.on('data', (d) => {
      buf += d;
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) out.write(prefix + line + '\n');
    });
  };
  pipe(child.stdout, process.stdout);
  pipe(child.stderr, process.stderr);
  return child;
});

const stop = () => children.forEach((c) => c.kill('SIGTERM'));
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
