# Agent notes

## Project overview

This repository is a freight-price calculator and Excel preview tool. The Rust/Axum server runs on port `8888` by default and serves the built Vue application from embedded files in `frontend/dist/`. Raw Excel workbooks and cell previews remain in the browser; normalized extracted calculation rules are sent to the server and held in process memory by default. Passing `--data-dir <directory>` persists them as `rules.json` and reloads them at startup. The frontend previews all sheets and their used rows/columns without requiring a freight-specific layout.

## Structure

- `src/main.rs` — Axum server, health endpoint, embedded frontend serving.
- `frontend/` — Vue 3 + TypeScript + Vite + Ant Design Vue application; SheetJS reads `.xls` and `.xlsx` files in the browser.
- `frontend/dist/` — production assets embedded into the Rust binary at compile time.

## Development

- Backend: `cargo run` (override the port with `PORT=... cargo run`); test with `cargo test`.
- Frontend: run `cd frontend && npm install` once, then `cd frontend && npm run dev` for Vite development (proxies `/api` to `http://localhost:8888`).
- Production: `cargo build --release` automatically runs the frontend build before embedding `frontend/dist/`. The Cargo build script watches frontend source and build configuration changes.

## Workbook behavior

The browser previews all worksheets and their used cells without requiring particular headers or freight columns. Raw workbook contents and preview cells are kept only in page memory; extracted rule sets can be uploaded as JSON and are stored in the server's in-memory map, or persisted under `--data-dir` when configured. Yuntu, Dingli Tong, and Lanjun quotation workbooks are detected across sheets to extract products, destinations/zones, weight bands, per-kg rates, per-piece fees, chargeable-weight rules, and insurance availability. The calculator selects a destination and compares all matching available services rather than requiring a service selection. Other freight-rule detection remains optional and best-effort; failure to recognize rules must not prevent workbook preview.

Avoid committing `node_modules/` or Rust `target/`.
