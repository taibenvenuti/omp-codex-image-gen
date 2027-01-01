import assert from "node:assert/strict";
import test from "node:test";
import { admitGeneration } from "../.test-dist/src/admission.js";

test("two active calls admit eight waiters in order and release each slot once", async () => {
  const signal = new AbortController().signal;
  const enter = () => admitGeneration("bounded-account", signal);
  const first = await enter();
  const second = await enter();
  const started = [];
  const waiting = Array.from({ length: 8 }, (_, index) => enter().then(release => {
    started.push(index);
    return release;
  }));
  await assert.rejects(enter(), /queue is full/);
  assert.deepEqual(started, []);
  first();
  first();
  for (const [index, pending] of waiting.entries()) {
    const release = await pending;
    assert.equal(started.length, index + 1);
    assert.equal(started[index], index);
    release();
  }
  second();
});

test("cancelled queued generation cannot dispatch; admission is bounded and account-local", async () => {
  const signal = new AbortController().signal;
  const releaseA = await admitGeneration("fixture-account", signal);
  const releaseB = await admitGeneration("fixture-account", signal);
  const cancelled = new AbortController();
  const pending = admitGeneration("fixture-account", cancelled.signal);
  const other = await admitGeneration("different-account", signal);
  other();
  cancelled.abort();
  await assert.rejects(pending, /No generation request/);
  releaseA();
  releaseB();
  const release = await admitGeneration("fixture-account", signal);
  release();
});
