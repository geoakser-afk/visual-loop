# visual-loop

A tiny headless-Chrome screenshot tool that renders a local HTML site at three breakpoints
(desktop / tablet / mobile) and runs automated visual-bug heuristics — so an AI agent (or you)
can *see* the render and read a machine summary of likely defects instead of blindly reading CSS.

Built so that automated frontend work can be verified by looking at pixels, not guessing.

## Setup

```bash
npm install    # installs playwright-core
```

You also need Chrome or Edge installed (it uses your existing browser, no separate download).

## Use

```bash
node shoot.mjs <siteDir> [--out <dir>] [--pages a.html,b.html] [--chrome <path>]
```

It writes PNG screenshots plus a `report.json` and `report.md` summarizing findings, ranked by
severity.

## What it catches

Runs an in-page audit after fonts/images settle:

- **Broken / collapsed / stretched images** (aspect-ratio mismatch with no `object-fit`)
- **Horizontal overflow** (the classic mobile "page scrolls sideways" bug) — names the widest element
- **Invisible gradient-clipped text** (`background-clip: text` with a transparent fill and no background)
- **Low-contrast text over photos** — flags for a human/vision check
- **Console + page errors**

It also clamps the device-scale-factor on very tall pages so full-page captures don't tile and
produce false "page renders twice" bugs.

## Why

Frontend fixes are easy to get *plausibly* right and *actually* wrong. This closes the loop: make
a change → render it for real → look at the result → fix → re-verify.

## License

MIT
