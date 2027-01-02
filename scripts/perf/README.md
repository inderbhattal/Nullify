# Performance harness

Measures what the extension costs, so a change can be compared with the state before it.

```sh
npm run build:rules && npm run build:ext       # the numbers are taken from rules/ and dist/
out=$(mktemp -d)                                        # results stay out of the repository
npm run perf:baseline -- --out "$out/before.json"       # about three minutes
# ... make the change, build again ...
npm run perf:baseline -- --out "$out/after.json"
npm run perf:diff -- "$out/before.json" "$out/after.json"   # what moved beyond noise
node scripts/perf/report.mjs "$out/after.json" > "$out/after.md"   # every number, with its method
```

Without `--out` the baseline goes to the system's temporary directory and its path is printed. The measuring builds (`variants.mjs`) go to a directory of the harness's own there as well; `--variants-dir` names another, which must be new, empty, or one an earlier run made. Nothing else is ever deleted. `--quick` takes fewer samples; `--no-builds` and `--no-variants` skip the two slowest parts.

What it can and cannot say:

- **Counts and bytes are exact**: Chrome API calls per frame, storage and IndexedDB reads, bundle sizes, payload sizes. These are the numbers budgets are put on.
- **Timings are Node timings** against the repository's own test stubs (`tests/sw-harness`). They rank costs and show a change's direction. They are not what Chrome pays, and nothing here measures CSS parsing, style recalculation, IPC or IndexedDB on disk.
- Each section runs in its own process. A timing is the median of several rounds; `diff.mjs` reports it only when it moves by more than three times its spread and at least 10 %.

## Budgets

`tests/perf-budget.test.mjs` runs in `npm test` and fails when a count or a size goes over its ceiling: Chrome calls per worker start and per frame in each flag mode, storage and IndexedDB reads per frame, fetches of the packaged sources during a start, rows read from the page-bundle store, scriptlet lookups for hosts without rules, the reply such a host gets, and the bytes of each bundle. It uses `worker-env.mjs` from this folder, so a budget and the harness's number for it are measured the same way. It asserts nothing about time.

When a budget trips, its message says what was measured. `NULLIFY_BUDGET_PRINT=1 node --test tests/perf-budget.test.mjs` prints every value beside its budget.

## Sections

Each is runnable alone, for example `node scripts/perf/worker.mjs`:

- `bundles.mjs`: size and load cost of every bundle in `dist/`, in `node:vm`.
- `variants.mjs`, `variant-cost.mjs`: a bundle rebuilt with a module stubbed out, to see what that module really costs.
- `worker.mjs`: one frame's life in the worker, per flag mode. The page's request is measured in the three orders a browser produces: after the frame's commit has been dealt with, while the commit's `insertCSS` is still out, and before the commit. Only in the last does the reply carry the style sheet.
- `worker-more.mjs`: the per-request statistics path, start-up call sequence, index rebuild, user-filter apply, table compile.
- `start-cost.mjs`: what a worker start pays before it can answer a page, with the packaged sources served as text the way Chrome serves them.
- `worker-sizes.mjs`: reply sizes across real hosts, and memory growth (`--expose-gc`).
- `page-hot.mjs`: per-call overhead of scriptlet wrappers and the YouTube shield.
- `heap-per-frame.mjs <file>`: heap kept by one loaded copy of a bundle.
- `cpuprofile-top.mjs <file.cpuprofile>`: rank a CPU profile, for example of `node --cpu-prof scripts/build-rules.mjs`.
