---
"obsidian-terminal": patch
---

Opening many terminals no longer makes their WebGL renderers restart each other in a loop, which used CPU even while every terminal was idle. Terminals beyond what WebGL can hold draw with canvas instead. (by [@janah01](https://github.com/janah01))
