import assert from "node:assert/strict";
import { test } from "node:test";

import { putStaged } from "../src/publish.mjs";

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
