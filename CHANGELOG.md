# Changelog

## 0.6.0

- Go backend code coverage: a `go-cover` server collector for change coverage.
  - Live mode: the reporter resets the Go cover helper's counters when the batch starts and reads a snapshot when it ends. It needs `@testchimp/code-coverage` 0.2.0 or later and the server built with `go build -cover -covermode=atomic`.
  - Deferred mode: the reporter clears stale Go coverage files under `.testchimp/` at the start and the batch reads them after the server exits (`testchimp coverage collect`).
  - A helper that refuses the reset (HTTP 409, for example a binary built without `-covermode=atomic`) marks the collector as not collected. It does not fail the test run.
  - Reset and snapshot calls to one helper are never made at the same time.
  - Known limitation in live mode: the reset also zeroes counters for `init()` and server startup code, so those functions do not show as covered by a batch. This is expected. Use deferred mode if you need startup code counted.
