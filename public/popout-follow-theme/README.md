# Pop-out terminal and Follow theme: before and after

Obsidian 1.15.1 on macOS, Linux (Ubuntu 26.04, headless) and Windows 11, each in a private profile and a throwaway
vault, driven through the DevTools protocol (no OS pointer or keyboard). Two terminals with Follow theme: one stays in
the main window, one is moved into a pop-out window. Each step changes the appearance once and fires nothing else.

- `N-step.png` (macOS), `linux-N-step.png`, `win-N-step.png`: both windows 5 s after the change. Top row: fork main
  before this fix; bottom row: with the fix.
- `.gif` of the same name: the same, captured before the change and about every 0.2 s for 1.1 s after it.

Steps: 1 dark to light, 2 light to dark, 3 dark to light again, 4 accent colour, 5 a CSS snippet that tints the
light background.
