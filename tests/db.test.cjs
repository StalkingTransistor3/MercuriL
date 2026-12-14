const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { getPool, getIngestPool } = require('../lib/db');

// Exercise pg-pool's real acquisition timers without an external database.
class DelayedClient extends EventEmitter {
  connect(callback) {
    this.connectCallback = callback;
    this.timer = setTimeout(() => {
      this.connected = true;
      this.connectCallback = null;
      callback(null);
    }, 2200);
  }

  isConnected() { return Boolean(this.connected); }

  end(callback) {
    clearTimeout(this.timer);
    this.connectCallback?.(new Error('Connection closed'));
    this.connectCallback = null;
    callback?.();
  }
}

test('interactive connections tolerate more than two seconds while ingestion remains bounded', async () => {
  const previous = process.env.DATABASE_URL;
  process.env.DATABASE_URL = 'postgres://fixture:fixture@localhost/fixture';
  const interactive = getPool();
  const ingest = getIngestPool();
  interactive.Client = DelayedClient;
  ingest.Client = DelayedClient;
  try {
    assert.equal(getPool(), interactive);
    assert.equal(getIngestPool(), ingest);
    assert.notEqual(interactive, ingest);
    assert.equal(interactive.options.connectionTimeoutMillis, 10000);
    assert.equal(ingest.options.connectionTimeoutMillis, 2000);
    assert.equal(interactive.options.max, 5);
    assert.equal(ingest.options.max, 2);
    const client = await interactive.connect();
    client.release();
    await assert.rejects(ingest.connect(), /connection timeout/);
    assert.equal(ingest.totalCount, 0);
    assert.equal(ingest.waitingCount, 0);
  } finally {
    await interactive.end();
    await ingest.end();
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  }
});
