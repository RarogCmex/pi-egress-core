import { describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { Readable } from "node:stream";
import {
  RETRYABLE_STATUSES,
  bufferRequestBody,
  buildRetryAgentOptions,
  headersToRecord,
  makeRetryFunction,
  resolvePiUndici,
  resolveRetryDelayMs,
  withTransparentRetry,
} from "../dist/index.js";

describe("headersToRecord", () => {
  it("normalizes undici flat header arrays, plain objects, and Headers instances", () => {
    assert.deepEqual(
      headersToRecord(["Content-Type", "application/json", "X-Tag", ["a", "b"]]),
      { "content-type": "application/json", "x-tag": "a, b" },
    );
    assert.deepEqual(
      headersToRecord({ Authorization: "Bearer k", "X-Custom": ["1", "2"] }),
      { authorization: "Bearer k", "x-custom": "1, 2" },
    );
    const h = new Headers({ "Retry-After": "5", "X-Req": "abc" });
    assert.deepEqual(headersToRecord(h), { "retry-after": "5", "x-req": "abc" });
    assert.deepEqual(headersToRecord(null), {});
  });
});

describe("bufferRequestBody", () => {
  it("passes through replayable bodies and buffers async iterables and Readable streams", async () => {
    assert.equal(await bufferRequestBody(undefined), undefined);
    assert.equal(await bufferRequestBody(null), null);
    assert.equal(await bufferRequestBody("hello"), "hello");

    const bytes = new Uint8Array([1, 2, 3]);
    assert.strictEqual(await bufferRequestBody(bytes), bytes);

    const ab = new TextEncoder().encode("ab-data").buffer;
    const fromAb = await bufferRequestBody(ab);
    assert.ok(fromAb instanceof Uint8Array);
    assert.equal(Buffer.from(fromAb).toString("utf8"), "ab-data");

    async function* gen(): AsyncGenerator<Uint8Array | string> {
      yield Buffer.from("part1-");
      yield "part2";
    }
    const buffered = await bufferRequestBody(gen());
    assert.ok(buffered instanceof Uint8Array);
    assert.equal(Buffer.from(buffered).toString("utf8"), "part1-part2");

    const readable = Readable.from([Buffer.from("stream-"), Buffer.from("body")]);
    const fromStream = await bufferRequestBody(readable);
    assert.ok(fromStream instanceof Uint8Array);
    assert.equal(Buffer.from(fromStream).toString("utf8"), "stream-body");

    async function* empty(): AsyncGenerator<Uint8Array> {}
    const fromEmpty = await bufferRequestBody(empty());
    assert.ok(fromEmpty instanceof Uint8Array);
    assert.equal(fromEmpty.length, 0);
  });

  it("aborts immediately when AbortSignal is already aborted or aborts mid-stream", async () => {
    const preAborted = new AbortController();
    preAborted.abort(new Error("cancelled-before"));
    let iterated = false;
    const neverRead = {
      async *[Symbol.asyncIterator]() {
        iterated = true;
        yield "x";
      },
    };
    await assert.rejects(
      () => bufferRequestBody(neverRead, preAborted.signal),
      /cancelled-before/,
    );
    assert.equal(iterated, false);

    const midAbort = new AbortController();
    let returned = false;
    const slowStream = {
      [Symbol.asyncIterator]() {
        let count = 0;
        return {
          async next() {
            count += 1;
            if (count === 1) return { value: Buffer.from("first"), done: false };
            return new Promise<IteratorResult<Uint8Array>>(() => {
              // hangs unless aborted
            });
          },
          async return() {
            returned = true;
            return { value: undefined, done: true };
          },
        };
      },
    };
    setTimeout(() => midAbort.abort(new Error("cancelled-mid")), 15);
    await assert.rejects(
      () => bufferRequestBody(slowStream, midAbort.signal),
      /cancelled-mid/,
    );
    assert.equal(returned, true);
  });
});

describe("resolveRetryDelayMs and makeRetryFunction", () => {
  it("honors Retry-After-Ms, Retry-After seconds/HTTP-date, backoff modes, and clamping", () => {
    const cfg = { minDelayMs: 500, maxDelayMs: 30_000 };
    const now = Date.UTC(2026, 7, 27, 12, 0, 0);

    assert.equal(resolveRetryDelayMs({ "retry-after-ms": "1200" }, 1, cfg, now), 1200);
    assert.equal(resolveRetryDelayMs({ "retry-after-ms": "1200", "retry-after": "99" }, 1, cfg, now), 1200);
    assert.equal(resolveRetryDelayMs({ "retry-after": "7" }, 1, cfg, now), 7000);
    assert.equal(resolveRetryDelayMs({ "retry-after": "Thu, 27 Aug 2026 12:00:05 GMT" }, 1, cfg, now), 5000);
    assert.equal(resolveRetryDelayMs({}, 1, cfg, now), 500);
    assert.equal(resolveRetryDelayMs({}, 2, cfg, now), 1000);
    assert.equal(resolveRetryDelayMs({}, 3, cfg, now), 2000);
    assert.equal(resolveRetryDelayMs({}, 3, { ...cfg, backoff: "fixed" }, now), 500);
    assert.equal(resolveRetryDelayMs({ "retry-after-ms": "100" }, 1, cfg, now), 500);
    assert.equal(resolveRetryDelayMs({ "retry-after-ms": "999999" }, 1, cfg, now), 30_000);
  });

  it("retries retryable statuses within separate 4xx/5xx budgets and passes through non-retryable errors", async () => {
    const scheduled: Array<{ attempt: number; status: number; delayMs: number }> = [];
    const retry = makeRetryFunction({
      maxRetries: 1,
      maxServerRetries: 2,
      minDelayMs: 10,
      maxDelayMs: 50,
      onRetryScheduled: (info) => scheduled.push(info),
    });

    let outcome: unknown = "unset";
    const timer = retry({ statusCode: 429, headers: { "retry-after-ms": "15" } }, { state: { counter: 1 } }, (e) => {
      outcome = e;
    });
    assert.ok(timer !== undefined, "returns timer handle so RetryHandler can cancel on abort");
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(outcome, null);
    assert.deepEqual(scheduled, [{ attempt: 1, status: 429, delayMs: 15 }]);

    // 429 attempt 2 exceeds maxRetries=1 -> stops immediately
    const err429 = { statusCode: 429, headers: {} };
    retry(err429, { state: { counter: 2 } }, (e) => {
      outcome = e;
    });
    assert.strictEqual(outcome, err429);

    // 503 attempt 2 is within maxServerRetries=2 -> retries
    outcome = "unset";
    retry({ statusCode: 503, headers: {} }, { state: { counter: 2 } }, (e) => {
      outcome = e;
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(outcome, null);

    // 404 is non-retryable
    const err404 = { statusCode: 404, headers: {} };
    retry(err404, { state: { counter: 1 } }, (e) => {
      outcome = e;
    });
    assert.strictEqual(outcome, err404);

    // Transport error without statusCode is not retried here
    const connErr = Object.assign(new Error("reset"), { code: "ECONNRESET" });
    retry(connErr, { state: { counter: 1 } }, (e) => {
      outcome = e;
    });
    assert.strictEqual(outcome, connErr);

    const opts = buildRetryAgentOptions({ maxRetries: 1, maxServerRetries: 3, minDelayMs: 10, maxDelayMs: 100 });
    assert.equal(opts.maxRetries, 3);
    assert.equal(opts.throwOnError, false);
    assert.deepEqual(opts.statusCodes, [...RETRYABLE_STATUSES]);
    assert.ok(Array.isArray(opts.methods) && (opts.methods as string[]).includes("POST"));
  });
});

describe("withTransparentRetry over real undici RetryAgent and local HTTP server", () => {
  it("replays one-shot async-iterable POST bodies across 429/503 retries and delivers final 200 or exhausted status", async () => {
    const resolved = resolvePiUndici();
    assert.ok(resolved.undici?.RetryAgent);
    const undici = resolved.undici as unknown as {
      Agent: new () => { dispatch(o: unknown, h: unknown): boolean; close(): Promise<void> };
      RetryAgent: new (a: unknown, o: Record<string, unknown>) => { dispatch(o: unknown, h: unknown): boolean; close(): Promise<void> };
      fetch: (url: string, init?: Record<string, unknown>) => Promise<{ status: number; text(): Promise<string> }>;
    };

    const requests: Array<{ method?: string; body: string }> = [];
    let always429 = false;
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => {
        body += c;
      });
      req.on("end", () => {
        requests.push({ method: req.method, body });
        if (always429) {
          res.writeHead(429, { "retry-after-ms": "10" });
          res.end('{"error":"rate"}');
          return;
        }
        const attempt = requests.length;
        if (attempt === 1) {
          res.writeHead(429, { "retry-after-ms": "15" });
          res.end('{"error":"rate"}');
          return;
        }
        if (attempt === 2) {
          res.writeHead(503);
          res.end("busy");
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"ok":true}');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as { port: number }).port;
    const agent = new undici.Agent();
    const retried = withTransparentRetry(
      agent,
      { maxRetries: 2, minDelayMs: 10, maxDelayMs: 50 },
      { RetryAgent: undici.RetryAgent },
    );

    try {
      async function* oneShotBody(): AsyncGenerator<Uint8Array> {
        yield new TextEncoder().encode('{"model":"m1",');
        yield new TextEncoder().encode('"prompt":"hi"}');
      }
      const res = await undici.fetch(`http://127.0.0.1:${port}/v1/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: oneShotBody(),
        duplex: "half",
        dispatcher: retried,
      });
      assert.equal(res.status, 200);
      assert.equal(await res.text(), '{"ok":true}');
      assert.equal(requests.length, 3);
      for (const req of requests) {
        assert.equal(req.method, "POST");
        assert.equal(req.body, '{"model":"m1","prompt":"hi"}');
      }

      // Exhaustion returns real 429 response rather than throwing
      requests.length = 0;
      always429 = true;
      const exhaustedRetry = withTransparentRetry(
        agent,
        { maxRetries: 1, minDelayMs: 10, maxDelayMs: 20 },
        { RetryAgent: undici.RetryAgent },
      );
      const res2 = await undici.fetch(`http://127.0.0.1:${port}/v1/chat`, {
        method: "POST",
        body: "ping",
        dispatcher: exhaustedRetry,
      });
      assert.equal(res2.status, 429);
      assert.equal(await res2.text(), '{"error":"rate"}');
      assert.equal(requests.length, 2);
    } finally {
      await retried.close();
      await new Promise<void>((done) => server.close(() => done()));
    }
  });

  it("cancels pending retry backoff immediately when AbortSignal aborts", async () => {
    const resolved = resolvePiUndici();
    assert.ok(resolved.undici?.RetryAgent);
    const undici = resolved.undici as unknown as {
      Agent: new () => { dispatch(o: unknown, h: unknown): boolean; close(): Promise<void> };
      RetryAgent: new (a: unknown, o: Record<string, unknown>) => { dispatch(o: unknown, h: unknown): boolean; close(): Promise<void> };
      fetch: (url: string, init?: Record<string, unknown>) => Promise<{ status: number; text(): Promise<string> }>;
    };

    let hits = 0;
    const server = http.createServer((_req, res) => {
      hits += 1;
      res.writeHead(429, { "retry-after": "5" });
      res.end("slow");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as { port: number }).port;
    const agent = new undici.Agent();
    const retried = withTransparentRetry(
      agent,
      { maxRetries: 3, minDelayMs: 5_000, maxDelayMs: 10_000 },
      { RetryAgent: undici.RetryAgent },
    );

    try {
      const ac = new AbortController();
      setTimeout(() => ac.abort(new Error("user-esc")), 50);
      const started = Date.now();
      await assert.rejects(
        () =>
          undici.fetch(`http://127.0.0.1:${port}/v1/chat`, {
            method: "POST",
            body: "hi",
            signal: ac.signal,
            dispatcher: retried,
          }),
        (err: unknown) => err instanceof Error && (err.message.includes("user-esc") || err.name === "AbortError"),
      );
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 1_000, `abort should cancel 5s backoff promptly, took ${elapsed}ms`);
      assert.equal(hits, 1);

      // Direct dispatch({ signal }) path also aborts mid-backoff
      const ac2 = new AbortController();
      setTimeout(() => ac2.abort(new Error("direct-esc")), 50);
      const err2 = await new Promise<unknown>((resolve) => {
        retried.dispatch(
          { origin: `http://127.0.0.1:${port}`, path: "/v1/chat", method: "POST", body: "hi", signal: ac2.signal },
          {
            onRequestStart() {},
            onResponseStart() {},
            onResponseData() {},
            onResponseEnd() {
              resolve(new Error("unexpected end"));
            },
            onResponseError(_c: unknown, e: unknown) {
              resolve(e);
            },
          },
        );
      });
      assert.ok(err2 instanceof Error && err2.message.includes("direct-esc"));
    } finally {
      await retried.close();
      await new Promise<void>((done) => server.close(() => done()));
    }
  });
});
