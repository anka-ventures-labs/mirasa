import assert from "node:assert/strict";
import { test } from "node:test";

import { putStaged } from "../src/publish.mjs";
import { mapLimit } from "../src/verify-export.mjs";

const upload = { path: "godot/a.png", url: "https://uploads.example/a", headers: { "x-sum": "1" } };
const body = Buffer.from("picture");

/** Answers in order: a status, or an error to throw. */
function server(...answers) {
  const seen = [];
  const reply = async (url, options) => {
    seen.push({ url, ...options });
    const next = answers[Math.min(seen.length, answers.length) - 1];
    if (next instanceof Error) throw next;
    return { ok: next < 300, status: next };
  };
  return { reply, seen };
}

test("a dropped upload is sent again, whole", async () => {
  const cut = Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
  const { reply, seen } = server(502, cut, 200);
  await putStaged(reply, upload, body, [0, 0, 0]);
  assert.equal(seen.length, 3);
  for (const s of seen) {
    assert.equal(s.body, body);
    assert.equal(s.headers["Content-Length"], "7");
    assert.equal(s.headers["x-sum"], "1");
  }
});

test("a refusal is final and a lasting fault ends with its reason", async () => {
  const refused = server(403);
  await assert.rejects(putStaged(refused.reply, upload, body, [0, 0, 0]), /godot\/a\.png' \(HTTP 403\)/);
  assert.equal(refused.seen.length, 1);
  const down = server(502);
  await assert.rejects(putStaged(down.reply, upload, body, [0, 0, 0]), /HTTP 502/);
  assert.equal(down.seen.length, 4);
});

test("mapLimit bounds concurrent in-flight work and preserves order", async () => {
  let active = 0;
  let peak = 0;
  const out = await mapLimit([1, 2, 3, 4, 5, 6, 7, 8], 3, async (n) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 5));
    active -= 1;
    return n * 10;
  });
  assert.deepEqual(out, [10, 20, 30, 40, 50, 60, 70, 80]);
  assert.equal(peak, 3);
});

test("a failed batch drains in-flight PUTs without starting more", async () => {
  const started = [];
  let finished = false;
  await assert.rejects(mapLimit([1, 2, 3], 2, async (n) => {
    started.push(n);
    if (n === 1) throw new Error("refused");
    await new Promise((resolve) => setImmediate(resolve));
    finished = true;
  }), /refused/);
  assert.equal(finished, true);
  assert.deepEqual(started, [1, 2]);
});
