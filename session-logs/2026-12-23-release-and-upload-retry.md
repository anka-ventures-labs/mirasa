# ZR3-1615 released with the true views, and uploads that try again

## Released

- ZR3-1615 as version 8, built and published from `eb29a9d`: 43 of 43 gates, 24 of 24 served files identical to the checked
  build. The public page answers in 0.7 s.
- Mac app replaced with the same build: 9 of 9 rooms walked, no failures. The three builds before it are kept beside it.

## The first attempt failed

One upload was cut off half way (`godot/blueprint.png`, HTTP 502; the proxy logged an unexpected end of the request). The
tool stopped there. The live tour was not touched, because a bundle becomes public only with the last step. The second
attempt went through unchanged.

`publish` now sends such a file again, up to three times. Refusals such as an expired signature are still final.

**Checked:** `node --test` in `ops/mirasa-ops`, 12 of 12. `test/upload.test.mjs` covers a dropped connection, a server
error, giving up, and a refusal that is not repeated. Not yet seen on a real dropped connection.
