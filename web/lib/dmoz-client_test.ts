import {
  assert,
  assertEquals,
  assertInstanceOf,
  assertRejects,
  assertThrows,
} from "jsr:@std/assert@^1";
import {
  type BackendConnect,
  DmozClient,
  DmozError,
  FILTERED_PAGE_REQUESTS_MAX,
  isBackendBusy,
  LANE_IN_FLIGHT_MAX,
  Status,
} from "./dmoz-client.ts";
import { LINK_SIZE, Op } from "./dmoz-protocol.gen.ts";
import {
  type FakeFrame,
  hangUp,
  responseFrame,
  startFakeBackend,
} from "./dmoz-fake-backend.ts";

const SHORT_TIMEOUT_MS = 150;

function pingOnly(frame: FakeFrame): Uint8Array | undefined {
  return frame.op === Op.Ping ? responseFrame(Op.Ping) : undefined;
}

Deno.test("a request timeout resets the connection so the next request is not queued behind a hung one", async () => {
  const backend = startFakeBackend((frame) =>
    frame.connection === 1 ? undefined : pingOnly(frame)
  );
  const client = new DmozClient("127.0.0.1", backend.port, SHORT_TIMEOUT_MS);
  try {
    await assertRejects(() => client.ping(), Error, "timed out");

    await client.ping();
    assertEquals(backend.connectionCount(), 2);
  } finally {
    client.close();
    await backend.close();
  }
});

Deno.test("an oversized frame fails only its own request and leaves the shared connection alone", async () => {
  const backend = startFakeBackend((frame) => {
    if (frame.op !== Op.Ping) return undefined;
    return responseFrame(Op.Ping);
  });
  const client = new DmozClient("127.0.0.1", backend.port, 2_000);
  try {
    await client.ping();
    const before = backend.frames.length;

    const error = await assertRejects(() => client.search("a".repeat(70_000)));
    assertInstanceOf(error, DmozError);
    assertEquals(error.status, Status.Invalid);

    await client.ping();
    assertEquals(backend.connectionCount(), 1);
    assertEquals(backend.frames.length, before + 1);
  } finally {
    client.close();
    await backend.close();
  }
});

function after<T>(ms: number, value: T): Promise<T> {
  return new Promise((resolve) => setTimeout(() => resolve(value), ms));
}

function connectIgnoringAbort(
  options: Deno.ConnectOptions,
): Promise<Deno.TcpConn> {
  return Deno.connect({ hostname: options.hostname, port: options.port });
}

function framesPerConnection(frames: FakeFrame[]): number[] {
  const counts = new Map<number, number>();
  for (const frame of frames) {
    counts.set(frame.connection, (counts.get(frame.connection) ?? 0) + 1);
  }
  return [...counts.values()];
}

async function withSilencedResetLog<T>(work: () => Promise<T>): Promise<T> {
  const originalError = console.error;
  const lines: unknown[] = [];
  console.error = (line: unknown) => lines.push(line);
  try {
    return await work();
  } finally {
    console.error = originalError;
  }
}

Deno.test("concurrent requests spread evenly over the lanes", async () => {
  const backend = startFakeBackend((frame) => after(50, pingOnly(frame)));
  const client = new DmozClient("127.0.0.1", backend.port, 2_000, {
    poolSize: 4,
  });
  try {
    await Promise.all(Array.from({ length: 8 }, () => client.ping()));

    assertEquals(backend.connectionCount(), 4);
    assertEquals(framesPerConnection(backend.frames), [2, 2, 2, 2]);
  } finally {
    client.close();
    await backend.close();
  }
});

Deno.test("a slow request on one lane does not delay a request on another", async () => {
  const backend = startFakeBackend((frame) =>
    after(frame.connection === 1 ? 300 : 0, pingOnly(frame))
  );
  const client = new DmozClient("127.0.0.1", backend.port, 2_000, {
    poolSize: 2,
  });
  try {
    const finished: string[] = [];
    const slow = client.ping().then(() => finished.push("slow"));
    const fast = client.ping().then(() => finished.push("fast"));
    await Promise.all([slow, fast]);

    assertEquals(finished, ["fast", "slow"]);
  } finally {
    client.close();
    await backend.close();
  }
});

Deno.test("a timeout resets its own lane and leaves another lane's in-flight request intact", async () => {
  const backend = startFakeBackend((frame) =>
    frame.connection === 1 ? undefined : after(300, pingOnly(frame))
  );
  const client = new DmozClient("127.0.0.1", backend.port, 400, {
    poolSize: 2,
  });
  const logged: string[] = [];
  const originalError = console.error;
  console.error = (line: string) => logged.push(line);
  try {
    const hung = assertRejects(
      () => client.ping(),
      Error,
      "dmozdb ping timed out after",
    );
    await after(250, undefined);
    const survivor = client.ping();

    await hung;
    await survivor;

    assertEquals(backend.connectionCount(), 2);
    assertEquals(logged.length, 1);
    assertEquals(JSON.parse(logged[0]).dmozLaneReset, 0);
    assertEquals(JSON.parse(logged[0]).rejected, 0);
  } finally {
    console.error = originalError;
    client.close();
    await backend.close();
  }
});

Deno.test("a request that timed out before its turn is never written", async () => {
  const backend = startFakeBackend(pingOnly);
  const slowConnect: BackendConnect = async (options) => {
    await after(300, undefined);
    return await connectIgnoringAbort(options);
  };
  const client = new DmozClient("127.0.0.1", backend.port, SHORT_TIMEOUT_MS, {
    poolSize: 1,
    connect: slowConnect,
  });
  try {
    await withSilencedResetLog(async () => {
      await assertRejects(() => client.ping(), Error, "timed out");
      await after(300, undefined);
    });

    assertEquals(backend.connectionCount(), 1);
    assertEquals(backend.frames.length, 0);
  } finally {
    client.close();
    await backend.close();
  }
});

Deno.test("a large burst the backend answers promptly completes with no busy rejection", async () => {
  const backend = startFakeBackend(pingOnly);
  const client = new DmozClient("127.0.0.1", backend.port, 5_000, {
    poolSize: 4,
  });
  try {
    await Promise.all(Array.from({ length: 400 }, () => client.ping()));

    assertEquals(backend.frames.length, 400);
    assertEquals(backend.connectionCount(), 4);
  } finally {
    client.close();
    await backend.close();
  }
});

Deno.test("once every lane has had a request outstanding past the threshold the next is refused at once as backend busy", async () => {
  const backend = startFakeBackend(() => undefined);
  const client = new DmozClient("127.0.0.1", backend.port, 5_000, {
    poolSize: 2,
    busyAfterMs: 50,
  });
  try {
    const held = [client.ping(), client.ping(), client.ping()].map((ping) =>
      ping.catch(() => undefined)
    );
    await after(100, undefined);

    const started = performance.now();
    const error = await assertRejects(() => client.ping());
    assert(isBackendBusy(error));
    assert(performance.now() - started < 30);
    assertEquals(backend.frames.length, 3);

    client.close();
    await Promise.all(held);
  } finally {
    client.close();
    await backend.close();
  }
});

Deno.test("a new request avoids a stuck lane while another lane still answers", async () => {
  const backend = startFakeBackend((frame) =>
    frame.connection === 1 ? undefined : pingOnly(frame)
  );
  const client = new DmozClient("127.0.0.1", backend.port, 5_000, {
    poolSize: 2,
    busyAfterMs: 50,
  });
  try {
    const hung = client.ping().catch(() => undefined);
    await after(100, undefined);

    await Promise.all(Array.from({ length: 6 }, () => client.ping()));
    assertEquals(
      backend.frames.filter((frame) => frame.connection === 1).length,
      1,
    );

    client.close();
    await hung;
  } finally {
    client.close();
    await backend.close();
  }
});

Deno.test("the per-lane count cap still refuses at once before any request is old", async () => {
  const backend = startFakeBackend(() => undefined);
  const client = new DmozClient("127.0.0.1", backend.port, 5_000, {
    poolSize: 1,
  });
  try {
    const held = Array.from(
      { length: LANE_IN_FLIGHT_MAX },
      () => client.ping().catch(() => undefined),
    );

    const error = await assertRejects(() => client.ping());
    assert(isBackendBusy(error));

    client.close();
    await Promise.all(held);
  } finally {
    client.close();
    await backend.close();
  }
});

function countingCloses(delayMs: number) {
  const sockets = { opened: 0, closed: 0 };
  const connect: BackendConnect = async (options) => {
    await after(delayMs, undefined);
    const conn = await connectIgnoringAbort(options);
    sockets.opened += 1;

    return {
      read: (buffer) => conn.read(buffer),
      write: (bytes) => conn.write(bytes),
      close: () => {
        sockets.closed += 1;
        conn.close();
      },
    };
  };
  return { sockets, connect };
}

Deno.test("a connect that lands after the client was closed has its socket closed", async () => {
  const backend = startFakeBackend(pingOnly);
  const { sockets, connect } = countingCloses(100);
  const client = new DmozClient("127.0.0.1", backend.port, 2_000, {
    poolSize: 1,
    connect,
  });
  try {
    const abandoned = assertRejects(() => client.ping(), Error, "lost");
    await after(20, undefined);
    client.close();
    await abandoned;
    await after(200, undefined);

    assertEquals(sockets, { opened: 1, closed: 1 });
    assertEquals(backend.frames.length, 0);
  } finally {
    await backend.close();
  }
});

Deno.test("a connect that lands after its request timed out has its socket closed", async () => {
  const backend = startFakeBackend(pingOnly);
  const { sockets, connect } = countingCloses(300);
  const client = new DmozClient("127.0.0.1", backend.port, SHORT_TIMEOUT_MS, {
    poolSize: 1,
    connect,
  });
  try {
    await withSilencedResetLog(async () => {
      await assertRejects(() => client.ping(), Error, "timed out");
      await after(300, undefined);
    });

    assertEquals(sockets, { opened: 1, closed: 1 });
    assertEquals(backend.frames.length, 0);
  } finally {
    await backend.close();
  }
});

Deno.test("a connect that never completes stops blocking the lane once its request times out", async () => {
  const backend = startFakeBackend(pingOnly);
  let connects = 0;
  const blackholedOnce: BackendConnect = (options) => {
    connects += 1;
    if (connects === 1) return new Promise(() => {});
    return connectIgnoringAbort(options);
  };
  const client = new DmozClient("127.0.0.1", backend.port, SHORT_TIMEOUT_MS, {
    poolSize: 1,
    connect: blackholedOnce,
  });
  try {
    await withSilencedResetLog(() =>
      assertRejects(() => client.ping(), Error, "timed out")
    );

    await client.ping();
    assertEquals(connects, 2);
  } finally {
    client.close();
    await backend.close();
  }
});

Deno.test("the real connect is abandoned through its abort signal", async () => {
  let signal: AbortSignal | undefined;
  const recording: BackendConnect = (options) => {
    signal = options.signal;
    return new Promise(() => {});
  };
  const client = new DmozClient("127.0.0.1", 1, SHORT_TIMEOUT_MS, {
    poolSize: 1,
    connect: recording,
  });

  await withSilencedResetLog(() =>
    assertRejects(() => client.ping(), Error, "timed out")
  );

  assertEquals(signal?.aborted, true);
});

function scriptedSocket(log: string[], id: number) {
  let closed = false;
  let wake = Promise.withResolvers<void>();
  const inbox: Array<Uint8Array | null> = [];
  const deliver = (bytes: Uint8Array | null) => {
    inbox.push(bytes);
    wake.resolve();
  };

  return {
    hangUp: () => deliver(null),
    async read(buffer: Uint8Array): Promise<number | null> {
      while (inbox.length === 0) {
        await wake.promise;
        wake = Promise.withResolvers();
      }
      const bytes = inbox.shift() ?? null;
      if (bytes === null) return null;

      buffer.set(bytes);
      return bytes.length;
    },
    write(frame: Uint8Array): Promise<number> {
      if (closed) {
        return Promise.reject(new Deno.errors.BadResource("Bad resource ID"));
      }
      const op = frame[4];
      const payload = op === Op.Stats
        ? new Uint8Array(48).fill(7)
        : new Uint8Array(0);

      log.push(`socket ${id} got op ${op}`);
      setTimeout(() => deliver(responseFrame(op, payload)), 5);
      return Promise.resolve(frame.length);
    },
    close() {
      closed = true;
      deliver(null);
    },
  };
}

Deno.test("a request racing a server hang-up is retried and never takes the next request's response", async () => {
  const log: string[] = [];
  const sockets: ReturnType<typeof scriptedSocket>[] = [];
  const client = new DmozClient("fake", 1, 1_000, {
    poolSize: 1,
    connect: () => {
      const socket = scriptedSocket(log, sockets.length + 1);
      sockets.push(socket);
      return Promise.resolve(socket);
    },
  });
  try {
    await client.ping();
    await after(20, undefined);
    log.length = 0;

    const go = Promise.withResolvers<void>();
    const racing = go.promise.then(() => client.ping());
    go.resolve();
    sockets[0].hangUp();

    await after(20, undefined);
    const stats = await client.stats();
    await racing;

    assertEquals(stats.categoryCount, Number(0x0707070707070707n));
    assertEquals(log, [
      `socket 2 got op ${Op.Ping}`,
      `socket 2 got op ${Op.Stats}`,
    ]);
  } finally {
    client.close();
  }
});

Deno.test("a response whose op is not the awaited one resets the lane instead of resolving", async () => {
  const backend = startFakeBackend((frame) =>
    responseFrame(frame.connection === 1 ? Op.Stats : frame.op)
  );
  const client = new DmozClient("127.0.0.1", backend.port, 2_000, {
    poolSize: 1,
  });
  const logged: string[] = [];
  const originalError = console.error;
  console.error = (line: string) => logged.push(line);
  try {
    await assertRejects(() => client.ping(), Error, "connection lost");

    assertEquals(logged.length, 1);
    assertEquals(
      JSON.parse(logged[0]).reason,
      "response op mismatch: awaited ping, got stats",
    );
    assertEquals(backend.frames.length, 1);

    await client.ping();
    assertEquals(backend.connectionCount(), 2);
  } finally {
    console.error = originalError;
    client.close();
    await backend.close();
  }
});

Deno.test("a read queued behind a timeout is retried on another lane that is not stuck", async () => {
  let answeredOnSecond = 0;
  const backend = startFakeBackend((frame) => {
    if (frame.connection === 1) return undefined;

    answeredOnSecond += 1;
    return after(answeredOnSecond === 1 ? 250 : 0, pingOnly(frame));
  });
  const client = new DmozClient("127.0.0.1", backend.port, 400, {
    poolSize: 2,
  });
  try {
    await withSilencedResetLog(async () => {
      const hung = assertRejects(() => client.ping(), Error, "timed out");
      const other = client.ping();
      await after(150, undefined);
      const queued = client.ping();

      await hung;
      await queued;
      await other;
    });

    assertEquals(backend.connectionCount(), 2);
    assertEquals(
      backend.frames.map((frame) => frame.connection),
      [1, 2, 1, 2],
    );
  } finally {
    client.close();
    await backend.close();
  }
});

Deno.test("a read queued behind a timeout fails when no other lane can take it", async () => {
  const backend = startFakeBackend(() => undefined);
  const client = new DmozClient("127.0.0.1", backend.port, 200, {
    poolSize: 1,
  });
  try {
    await withSilencedResetLog(async () => {
      const hung = assertRejects(() => client.ping(), Error, "timed out");
      const queued = assertRejects(
        () => client.ping(),
        Error,
        "connection lost",
      );

      await hung;
      await queued;
    });

    assertEquals(backend.connectionCount(), 1);
    assertEquals(backend.frames.length, 2);
  } finally {
    client.close();
    await backend.close();
  }
});

Deno.test("a read the server hung up on is retried once on a fresh connection", async () => {
  const backend = startFakeBackend((frame) =>
    frame.connection === 1 ? hangUp : pingOnly(frame)
  );
  const client = new DmozClient("127.0.0.1", backend.port, 2_000, {
    poolSize: 1,
  });
  try {
    await withSilencedResetLog(() => client.ping());

    assertEquals(backend.connectionCount(), 2);
    assertEquals(backend.frames.map((frame) => frame.connection), [1, 2]);
  } finally {
    client.close();
    await backend.close();
  }
});

Deno.test("a read is retried once only, so a second hang-up fails it", async () => {
  const backend = startFakeBackend(() => hangUp);
  const client = new DmozClient("127.0.0.1", backend.port, 2_000, {
    poolSize: 1,
  });
  try {
    await withSilencedResetLog(() =>
      assertRejects(() => client.ping(), Error, "connection lost")
    );

    assertEquals(backend.frames.length, 2);
  } finally {
    client.close();
    await backend.close();
  }
});

Deno.test("a write the server hung up on is not retried", async () => {
  const backend = startFakeBackend(() => hangUp);
  const client = new DmozClient("127.0.0.1", backend.port, 2_000, {
    poolSize: 1,
  });
  try {
    await withSilencedResetLog(() =>
      assertRejects(() => client.deleteLink(7), Error, "connection lost")
    );

    assertEquals(backend.frames.map((frame) => frame.op), [Op.DeleteLink]);
  } finally {
    client.close();
    await backend.close();
  }
});

Deno.test("a frame the socket accepts a few bytes at a time is still sent whole", async () => {
  const backend = startFakeBackend(() => responseFrame(Op.DeleteLink));
  const trickle: BackendConnect = async (options) => {
    const conn = await Deno.connect(options);
    return {
      read: (buffer) => conn.read(buffer),
      write: (bytes) => conn.write(bytes.subarray(0, 3)),
      close: () => conn.close(),
    };
  };
  const client = new DmozClient("127.0.0.1", backend.port, 2_000, {
    poolSize: 1,
    connect: trickle,
  });
  try {
    await client.deleteLink(7);

    assertEquals(backend.frames.length, 1);
    assertEquals(backend.frames[0].op, Op.DeleteLink);
    assertEquals(
      new DataView(backend.frames[0].payload.buffer).getBigUint64(0, true),
      7n,
    );
  } finally {
    client.close();
    await backend.close();
  }
});

Deno.test("a pool size outside 1..16 is refused when the client is built", () => {
  assertThrows(() => new DmozClient("127.0.0.1", 1, 1_000, { poolSize: 0 }));
  assertThrows(() => new DmozClient("127.0.0.1", 1, 1_000, { poolSize: 17 }));
});

interface FakeResponse {
  status: number;
  subStatus: number;
  count: number;
  payload: Uint8Array;
}

// The server reads a bounded number of rows per filtered page, so the rows it
// has to give sit behind pages that come back empty with a cursor. This fake
// answers `emptyPages` such pages, cursor 1, 2, 3 ..., then one link with no
// further page, and records the cursor each request carried.
function fakeServer(emptyPages: number) {
  const cursors: number[] = [];
  const request = (_op: number, payload: Uint8Array): Promise<FakeResponse> => {
    // list_all_links: [u32 offset][u32 limit], then [u8 status][u64 after_id].
    const view = new DataView(payload.buffer, payload.byteOffset);
    const afterId = payload.length === 17
      ? Number(view.getBigUint64(9, true))
      : 0;
    cursors.push(afterId);
    const reply = new Uint8Array(LINK_SIZE + 8);
    const replyView = new DataView(reply.buffer);
    if (afterId < emptyPages) {
      replyView.setBigUint64(0, BigInt(afterId + 1), true);
      return Promise.resolve({
        status: 0,
        subStatus: 0,
        count: 0,
        payload: reply.subarray(0, 8),
      });
    }
    replyView.setBigUint64(0, 92_002n, true);
    return Promise.resolve({
      status: 0,
      subStatus: 0,
      count: 1,
      payload: reply,
    });
  };
  return { cursors, request };
}

function clientWith(server: ReturnType<typeof fakeServer>): DmozClient {
  const client = new DmozClient("127.0.0.1", 1);
  Object.assign(client, { request: server.request });
  return client;
}

Deno.test("a filtered link list follows empty pages to the first row", async () => {
  const server = fakeServer(3);
  const page = await clientWith(server).listAllLinks({ status: "pending" });

  assertEquals(page.links.map((link) => link.id), [92_002]);
  assertEquals(page.nextAfterId, 0);
  assertEquals(server.cursors, [0, 1, 2, 3]);
});

Deno.test("a filtered link list stops following at the request bound and keeps the cursor", async () => {
  const server = fakeServer(FILTERED_PAGE_REQUESTS_MAX + 10);
  const page = await clientWith(server).listAllLinks({ status: "pending" });

  assertEquals(page.links, []);
  assertEquals(page.nextAfterId, FILTERED_PAGE_REQUESTS_MAX);
  assertEquals(server.cursors.length, FILTERED_PAGE_REQUESTS_MAX);
});
