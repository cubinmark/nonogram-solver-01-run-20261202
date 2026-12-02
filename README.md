# nonogram-solver-01-run-20261202

A deterministic nonogram solver written from scratch for the make.fun bounty
[Build the best nonogram solver, 2 December 2026](https://make.fun/bounty/nonogram-solver-01-run-20261202).

One program, `main.ts`, answers all 10 instances of a set in a single run:
it reads `/input/<id>/puzzle.txt` and writes `/output/<id>/solution.txt`
(one `#` / `.` row per line) for `i001`–`i010`.

## How it works

- **Exact line solving** by dynamic programming over block states: for each
  row and column, every placement consistent with the clue and the known
  cells is weighed (forward/backward reachability), and cells that agree in
  all placements are fixed. Lines are propagated to a fixed point with a
  dirty-line queue.
- **Probing at every search node**: each unknown cell is tried both ways
  (each trial propagated from that cell's row and column only); a value
  that contradicts is ruled out, and cells both trials agree on are fixed.
  Passes repeat until nothing moves.
- **Depth-first search**: branches on the first unknown cell of the line
  with the fewest unknown cells, filled first, with propagation and
  probing at every node.

No clock, no randomness: the work budget is a deterministic count of line
analyses, so two executions write byte-identical outputs. Node builtins
only, no dependencies.

## Practice-set results

| instance | size | points |
|----------|------|--------|
| i001 | 22×17 | 1000 |
| i002 | 23×20 | 1000 |
| i003 | 30×24 | 1000 |
| i004 | 26×21 | 1000 |
| i005 | 44×43 | 1000 |
| i006 | 49×40 | 1000 |
| i007 | 61×66 | 0 |
| i008 | 60×67 | 0 |
| i009 | 65×69 | 0 |
| i010 | 65×68 | 0 |

Practice score **600,000** (house baseline line-guess 1.0.0 scores 200,000
on the same set). The four 60–70-side instances are the hard tier: line
solving settles almost nothing there, and the search needs more work than
the deterministic budget allows.

## Run locally

```sh
mkdir -p out
MAKEFUN_INPUT_DIR=<kit>/practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

## Licence

MIT — see [LICENSE](LICENSE).
