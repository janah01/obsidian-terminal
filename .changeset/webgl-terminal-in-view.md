---
"obsidian-terminal": patch
---

With more than 16 terminals open, the terminal in view keeps WebGL. The hidden terminal shown least recently switches to canvas and gets WebGL back when it is shown again. A terminal in view that had to fall back to canvas tries WebGL again after two quiet minutes. (by [@janah01](https://github.com/janah01))
