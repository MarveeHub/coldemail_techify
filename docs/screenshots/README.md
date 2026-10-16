# Screenshot capture rules

Capture screenshots only from the final tested client flow. Use the exact app and provider versions used in the Windows or macOS rehearsal.

- Use fictional campaign data.
- Hide API keys, tokens, email addresses, account identifiers, billing details, and private repository URLs.
- Crop to the control and the context needed to find it.
- Keep browser chrome only when the URL or account selector is part of the instruction.
- Capture default scale at a readable desktop width.
- Record the operating system, app version, capture date, and source step in the manifest before changing a status to `verified`.
- Replace a screenshot when the visible control, label, or required path changes.

The Codex Chrome extension is the primary capture surface for normal authenticated browser flows. Chrome DevTools is for DOM, console, network, or extension debugging; it is not required for ordinary SOP screenshots.
