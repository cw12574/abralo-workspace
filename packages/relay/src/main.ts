import { createRelay } from './server.js';

// Run your own relay: RELAY_DATABASE=/data/relay.db PORT=8080 node main.js
const relay = createRelay({
  database: process.env.RELAY_DATABASE || 'relay.db',
  retentionDays: Number(process.env.RELAY_RETENTION_DAYS || 30),
});
const url = await relay.listen(Number(process.env.PORT || 8080), process.env.HOST || '0.0.0.0');
console.log(`Abralo relay listening on ${url}`);
const stop = async () => {
  await relay.close();
  process.exit(0);
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
