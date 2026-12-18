# Popkart-Lab Paper Manuscript (`NeurIPS D&B / ICLR` Template)

This directory contains a self-contained, zero-external-image LaTeX conference manuscript documenting the complete systems, algorithmic, neural distillation, physical lower-bound, and deterministic leaderboard verification results of `Popkart-lab`:

> **Breaking the Sub-Millisecond Chaos Barrier: Bit-Exact GPU Simulation, State-Machine-Isomorphic Evolutionary Control, and Physical Optimality Bounds in High-Speed Hybrid Racing**

## Files

- `main.tex` — Complete manuscript (`\S 1`–`\S 8` + Appendices `A`–`C`), including inline vector `TikZ` architecture and 66-generation world-record progression figures, portable `Algorithm 1` box, `Proposition 1` (Carnot/taut-string physical optimality floor), and 7 quantitative tables.
- `neurips_2026.sty` — Self-contained NeurIPS / ICLR US-Letter (`5.5in x 9.0in`) conference style package supporting:
  - `\usepackage[preprint]{neurips_2026}` (default preprint / technical report mode)
  - `\usepackage[anon]{neurips_2026}` (double-blind anonymous review mode for NeurIPS / ICLR submission)
  - `\usepackage[final]{neurips_2026}` (camera-ready mode)
- `references.bib` — BibTeX bibliography (`abbrvnat`).

## Compilation

### Option 1: Overleaf
Upload `main.tex`, `neurips_2026.sty`, and `references.bib` to a new Overleaf project and compile with **pdfLaTeX** (default). No external PNG/PDF figure assets are required because all figures are pure `TikZ` vector graphics.

### Option 2: Local TeX Live / MacTeX (`latexmk` or `pdflatex`)
```bash
cd docs/paper
latexmk -pdf main.tex
```
or manually:
```bash
cd docs/paper
pdflatex main.tex
bibtex main
pdflatex main.tex
pdflatex main.tex
```

### Option 3: `tectonic`
```bash
cd docs/paper
tectonic main.tex
```
