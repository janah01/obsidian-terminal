---
"obsidian-terminal": patch
---

On Windows with the ConPTY backend, the next command after a resize no longer prints over earlier output. When a pane was narrowed until long lines wrapped and then widened again, the next output landed rows above the prompt and overwrote the lines shown there. After widening, the prompt can now sit above blank rows, as in Windows Terminal. On the console host built into Windows, such a drag also loses far fewer lines. (by [@janah01](https://github.com/janah01))
