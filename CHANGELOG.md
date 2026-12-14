# Changelog

## 0.7.0

- Rust backend code coverage: a `rust-llvm-cov` server collector for change coverage. It needs the `@testchimp/code-coverage` release that adds Rust support, and a server built with `-C instrument-coverage`.
  - Live mode: the reporter resets the Rust cover helper's counters when the batch starts, reads a snapshot when it ends, and converts it to line coverage with `llvm-profdata` and `llvm-cov`. The binary comes from `binary` (resolved against the repo root) or is copied out of the container once per batch (`container` and `containerBinaryPath`).
  - Deferred mode: the reporter clears stale `*.profraw` files in `profileDir` (only under `.testchimp/`) at the start and the batch reads the profile after the server exits (`testchimp coverage collect`). The server must exit gracefully: a killed server writes nothing.
  - The llvm tools are looked up from the project directory, so a `rust-toolchain.toml` is honoured. They must come from the toolchain that built the binary.
  - A profile that does not belong to the binary is never read as zero coverage. The collector reports why: a rebuilt or different binary, llvm tools from another rustc, a binary built without `-C instrument-coverage`, an empty profile, or a toolchain too old for `--check-binary-ids`.
  - Report paths from another machine (a container build gives `/app/src/main.rs`) are matched to repo files by their `src/...` suffix, also when `sourceRoots` points at the `src` directory itself.
  - A helper that refuses the reset (HTTP 409) marks the collector as not collected. It does not fail the test run. Reset and snapshot calls to one helper are never made at the same time.
  - Known limitation in live mode: the reset also zeroes counters for startup code, so those functions do not show as covered by a batch. Use deferred mode if you need startup code counted.

## 0.6.0

- Go backend code coverage: a `go-cover` server collector for change coverage.
  - Live mode: the reporter resets the Go cover helper's counters when the batch starts and reads a snapshot when it ends. It needs `@testchimp/code-coverage` 0.2.0 or later and the server built with `go build -cover -covermode=atomic`.
  - Deferred mode: the reporter clears stale Go coverage files under `.testchimp/` at the start and the batch reads them after the server exits (`testchimp coverage collect`).
  - A helper that refuses the reset (HTTP 409, for example a binary built without `-covermode=atomic`) marks the collector as not collected. It does not fail the test run.
  - Reset and snapshot calls to one helper are never made at the same time.
  - Known limitation in live mode: the reset also zeroes counters for `init()` and server startup code, so those functions do not show as covered by a batch. This is expected. Use deferred mode if you need startup code counted.
