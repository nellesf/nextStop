import assert from "node:assert/strict";
import { createServer, type Socket } from "node:net";
import test, { type TestContext } from "node:test";
import { createDatabasePool } from "../../src/persistence/database.js";

const warning = JSON.stringify({ event: "database_idle_connection_closed" });

function localEnvironment(context: TestContext): void {
  const previous = { NEXTSTOP_RUNTIME: process.env.NEXTSTOP_RUNTIME, DATABASE_TRANSPORT: process.env.DATABASE_TRANSPORT };
  process.env.NEXTSTOP_RUNTIME = "vm";
  process.env.DATABASE_TRANSPORT = "direct-tls";
  context.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });
}

void test("idle pool errors remain handled and log no error or client contents", (context) => {
  localEnvironment(context);
  const logs: unknown[][] = [];
  context.mock.method(console, "warn", (...values: unknown[]) => { logs.push(values); });
  const pool = createDatabasePool("postgres://test:private-password@127.0.0.1/isolated_test");
  context.after(() => pool.end());
  const error = Object.assign(new Error("private SQL and route"), { detail: "private row", code: "private code" });
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.doesNotThrow(() => pool.emit("error", error, { password: "private-password" }));
  }
  assert.deepEqual(logs, [[warning], [warning]]);
});

void test("an idle socket loss is discarded and subsequent requests reconnect repeatedly", { timeout: 5_000 }, async (context) => {
  localEnvironment(context);
  let observed = Promise.withResolvers<void>();
  const logs: unknown[][] = [];
  // Observe the production handler's log, not a second pool error handler that
  // would accidentally prevent this regression test from detecting a crash.
  context.mock.method(console, "warn", (...values: unknown[]) => { logs.push(values); observed.resolve(); });
  const stub = await postgresStub(context);
  const pool = createDatabasePool(stub.url, { maxConnections: 1, connectionTimeoutMilliseconds: 1_000 });
  context.after(() => pool.end());
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.deepEqual((await pool.query<{ value: number }>("SELECT 1")).rows, [{ value: 1 }]);
    assert.equal(pool.idleCount, 1);
    observed = Promise.withResolvers<void>();
    const socket = [...stub.sockets][0]; assert.ok(socket);
    socket.end();
    await observed.promise;
    assert.equal(pool.totalCount, 0);
    assert.equal(pool.idleCount, 0);
  }
  assert.deepEqual((await pool.query<{ value: number }>("SELECT 1")).rows, [{ value: 1 }]);
  assert.equal(stub.connections(), 3);
  assert.deepEqual(logs, [[warning], [warning]]);
});

void test("a disconnected active write fails without replay and a later request reconnects", { timeout: 5_000 }, async (context) => {
  localEnvironment(context);
  const stub = await postgresStub(context, true);
  const pool = createDatabasePool(stub.url, { maxConnections: 1, connectionTimeoutMilliseconds: 1_000 });
  context.after(() => pool.end());
  const write = "INSERT INTO isolated_example VALUES (1)";
  await assert.rejects(pool.query(write), /Connection terminated/u);
  assert.deepEqual(stub.queries, [write]);
  assert.deepEqual((await pool.query<{ value: number }>("SELECT 1")).rows, [{ value: 1 }]);
  assert.deepEqual(stub.queries, [write, "SELECT 1"]);
  assert.equal(stub.connections(), 2);
});

/** Local protocol fixture only: no SQL execution, credentials, or remote database. */
async function postgresStub(context: TestContext, disconnectFirstQuery = false) {
  const sockets = new Set<Socket>();
  const queries: string[] = [];
  let connections = 0;
  const ready = packet("Z", Buffer.from("I"));
  const rowDescription = packet("T", Buffer.concat([
    int16(1), Buffer.from("value\0"), int32(0), int16(0), int32(23), int16(4), int32(-1), int16(0),
  ]));
  const row = packet("D", Buffer.concat([int16(1), int32(1), Buffer.from("1")]));
  const server = createServer((socket) => {
    sockets.add(socket); connections += 1;
    socket.on("close", () => sockets.delete(socket));
    let pending = Buffer.alloc(0);
    let startup = true;
    socket.on("data", (data: Buffer) => {
      pending = Buffer.concat([pending, data]);
      while (pending.length >= (startup ? 4 : 5)) {
        const length = pending.readInt32BE(startup ? 0 : 1) + (startup ? 0 : 1);
        if (pending.length < length) return;
        const message = pending.subarray(0, length); pending = pending.subarray(length);
        if (startup) {
          startup = false;
          socket.write(Buffer.concat([packet("R", int32(0)), ready]));
        } else if (message[0] === 81) { // Simple Query.
          queries.push(message.subarray(5, -1).toString());
          if (disconnectFirstQuery && queries.length === 1) socket.end();
          else socket.write(Buffer.concat([rowDescription, row, packet("C", Buffer.from("SELECT 1\0")), ready]));
        } else if (message[0] === 88) socket.end(); // Terminate.
      }
    });
  });
  context.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address(); assert.ok(address && typeof address !== "string");
  return { url: `postgres://isolated:isolated@127.0.0.1:${address.port}/isolated_test`, sockets, queries,
    connections: () => connections };
}

function int16(value: number): Buffer { const result = Buffer.alloc(2); result.writeInt16BE(value); return result; }
function int32(value: number): Buffer { const result = Buffer.alloc(4); result.writeInt32BE(value); return result; }
function packet(type: string, value: Buffer): Buffer {
  return Buffer.concat([Buffer.from(type), int32(value.length + 4), value]);
}
