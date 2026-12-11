import { Buffer } from "node:buffer";
import { readFile, writeFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Builds the published client SOP from its single Markdown source.
 *
 * There are exactly two files. `docs/client-setup.md` is the source, and the one
 * anybody edits. `docs/client-setup.html` is the one a client is given, written
 * from the source here, and `--check` fails if it has drifted.
 *
 * The HTML carries its screenshots inside it, so it is a single file that opens correctly
 * wherever it ends up: emailed, downloaded, or moved out of this folder. There used to be three
 * published copies (a second Markdown file, a linked HTML and a self-contained HTML). Three
 * files that are meant to be identical invite somebody to open, edit or send the wrong one, and
 * a client following a stale copy is exactly the failure this guide exists to prevent.
 *
 * The page design is not regenerated. The shell — the brand fonts, the warm off-white ramp,
 * the cover, the tab behaviour and the print rules — is lifted verbatim from the approved
 * document and lives in `sop-head.html` and `sop-tail.html`. The two editorial judgements the
 * Markdown cannot carry (which words take the serif accent, and whether a callout is a note,
 * a warning or a fix-it) live in `sop-style.json`. Content changes belong in the Markdown;
 * only styling decisions belong in the JSON.
 */

// `fileURLToPath`, not `URL.pathname`: the pathname of a Windows file URL keeps a leading slash
// (`/C:/...`), which `resolve` then treats as a second drive-relative segment and turns into
// `C:\C:\...`, so the generator could not find its own source on Windows.
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SOURCE = resolve(ROOT, "docs/client-setup.md");
const OUT_HTML = resolve(ROOT, "docs/client-setup.html");
const SHOTS = resolve(ROOT, "docs/screenshots");

type Style = {
  accents: Record<string, string>;
  ids: Record<string, string>;
  callouts: Record<string, "note" | "warn" | "help">;
  screenshots?: Record<string, {
    maxWidth?: number;
    scale?: number;
    sideBySide?: boolean;
    frameless?: boolean;
    crop?: {
      x: number;
      y: number;
      width: number;
      height: number;
      sourceWidth: number;
      sourceHeight: number;
    };
    annotations: Array<{
      label: string;
      /** Click order, shown as a numbered badge. Only set when a screenshot has more than one step. */
      n?: number;
      x: number;
      y: number;
      width: number;
      height: number;
    }>;
  }>;
};

/**
 * Every style key the build actually matched.
 *
 * A key that no longer matches anything is how a safety callout quietly becomes an ordinary
 * note: rename the sentence it is keyed on, and the lookup misses, and the page still builds
 * looking almost right. Orphans therefore fail the build rather than degrading silently.
 */
const usedStyleKeys = new Set<string>();

/** How each part is named in the tab button and, when printed, above its section. */
const PART_NAMES: Record<number, { tab: string; printed: string }> = {
  1: { tab: "GitHub", printed: "GitHub" },
  2: { tab: "Coding IDE", printed: "Coding IDE" },
  3: { tab: "Connect tools", printed: "Connect your tools" },
  4: { tab: "Build campaign", printed: "Build your campaign" },
  5: { tab: "Help", printed: "Help and recovery" },
};

/* ------------------------------------------------------------------ inline */

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * A sentinel that cannot occur in the guide, used to park a rendered code span while the rest
 * of the inline pass runs over the text around it.
 */
const CODE_MARK = "\u0001CODE\u0001";

/**
 * Inline Markdown, in the order that keeps code spans literal: code first, so that a
 * backticked `**value**` stays a backticked `**value**` rather than turning bold.
 */
function inline(text: string): string {
  const codes: string[] = [];
  let out = text.replace(/`([^`]+)`/g, (_m, code: string) => {
    codes.push(`<code>${escapeHtml(code)}</code>`);
    return `${CODE_MARK}${codes.length - 1}${CODE_MARK}`;
  });
  out = escapeHtml(out);
  out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, label: string, href: string) =>
    `<a href="${href}">${label}</a>`);
  out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  // Single emphasis carries the Techify serif italic rather than a plain <em>, which is
  // reserved for the accent on a heading.
  out = out.replace(/\*([^*]+)\*/g, '<span class="ser">$1</span>');
  out = out.replace(new RegExp(`${CODE_MARK}(\\d+)${CODE_MARK}`, "g"),
    (_m, index: string) => codes[Number(index)]);
  return out;
}

function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[`*_]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** Wrap the accented words in the Techify serif `<em>`, leaving the rest as ordinary inline. */
function heading(text: string, accent: string | undefined, id?: string): string {
  if (!accent) return inline(text);
  if (id) usedStyleKeys.add(`accents:${id}`);
  const at = text.indexOf(accent);
  if (at < 0) throw new Error(`Accent ${JSON.stringify(accent)} is not in heading ${JSON.stringify(text)}`);
  const before = text.slice(0, at);
  const after = text.slice(at + accent.length);
  return `${before ? inline(before) : ""}<em>${inline(accent)}</em>${after ? inline(after) : ""}`;
}

/* ------------------------------------------------------------------- blocks */

type Line = string;

function isFence(line: Line): boolean {
  return /^\s*```/.test(line);
}

/**
 * Renders one run of Markdown block elements. Used for a whole part and, recursively, for the
 * indented body of a list item, which is the only place this guide nests anything.
 */
function renderBlocks(lines: Line[], style: Style, context: { step: number; part: number }): string {
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (!line.trim()) { i += 1; continue; }

    if (/^---\s*$/.test(line)) {
      out.push('<hr class="divider">');
      i += 1;
      continue;
    }

    // Headings ------------------------------------------------------------
    const head = /^(#{2,4})\s+(.*)$/.exec(line);
    if (head) {
      const level = head[1].length;
      const text = head[2].trim();
      const step = /^Step (\d+)\.\s+(.*)$/.exec(text);
      if (step) {
        context.step = Number(step[1]);
        const title = step[2];
        const id = `part-${context.part}-step-${step[1]}-${slug(title)}`;
        const num = step[1].padStart(2, "0");
        out.push(
          `<div class="step" id="${id}"><div class="step-num">${num}</div>`
          + `<h2>${heading(title, style.accents[id], id)}</h2></div>`,
        );
      } else {
        const idKey = `${text}|${context.step}`;
        if (idKey in style.ids) usedStyleKeys.add(`ids:${idKey}`);
        const id = style.ids[idKey] ?? slug(text);
        const tag = level === 2 ? "h2" : level === 3 ? "h3" : "h4";
        out.push(`<${tag} id="${id}">${heading(text, style.accents[id], id)}</${tag}>`);
      }
      i += 1;
      continue;
    }

    // Fenced code ---------------------------------------------------------
    if (isFence(line)) {
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !isFence(lines[i])) { body.push(lines[i]); i += 1; }
      i += 1;
      out.push(`<pre class="code"><code>${escapeHtml(body.join("\n"))}</code></pre>`);
      continue;
    }

    // Screenshot ----------------------------------------------------------
    const shot = /^!\[(.*)\]\(screenshots\/([^)]+)\)\s*$/.exec(line);
    if (shot) {
      const [, alt, file] = shot;
      const screenshotStyle = style.screenshots?.[file];
      const annotations = screenshotStyle?.annotations ?? [];
      const crop = screenshotStyle?.crop;
      const marks = annotations.map((annotation) => (
        `<span class="shot-mark"${annotation.n ? ` data-n="${annotation.n}"${badgeSide(annotation)}` : ""} style="left:${annotation.x}%;top:${annotation.y}%;width:${annotation.width}%;height:${annotation.height}%"></span>`
      )).join("");
      const frameStyle = crop
        ? ` style="aspect-ratio:${crop.width}/${crop.height};overflow:hidden"`
        : "";
      // `scale` deliberately enlarges a small-text capture, such as an agent chat message,
      // past its natural width; the page column still caps it.
      const scaledWidth = screenshotStyle?.scale
        ? Math.round(pngWidth(file) * screenshotStyle.scale)
        : undefined;
      const figureStyle = scaledWidth
        ? ` style="width:${scaledWidth}px"`
        : screenshotStyle?.maxWidth
          ? ` style="max-width:${screenshotStyle.maxWidth}px"`
          : "";
      const figureClass = [
        "shot",
        screenshotStyle?.sideBySide ? "side-by-side" : "",
        screenshotStyle?.frameless ? "frameless" : "",
        crop ? "cropped" : "",
      ].filter(Boolean).join(" ");
      const imageStyle = crop
        ? ` style="position:absolute;max-width:none;width:${(crop.sourceWidth / crop.width) * 100}%;left:${(-crop.x / crop.width) * 100}%;top:${(-crop.y / crop.height) * 100}%"`
        : scaledWidth
          ? ' style="width:100%"'
          : "";
      out.push(
        `<figure class="${figureClass}" data-file="${file}"${figureStyle}>`
        + `<div class="shot-image"${frameStyle}><img src="screenshots/${file}" alt="${escapeHtml(alt)}" loading="lazy"${imageStyle}`
        + ` onerror="this.closest('.shot').classList.add('pending');this.remove()">${marks}</div>`
        + `</figure>`,
      );
      i += 1;
      continue;
    }

    // Blockquote: a lone bold line is a client phrase, anything else a callout -----
    if (line.startsWith(">")) {
      const quoted: string[] = [];
      while (i < lines.length && lines[i].startsWith(">")) {
        quoted.push(lines[i].replace(/^>\s?/, ""));
        i += 1;
      }
      const joined = quoted.join(" ").trim();
      const phrase = /^\*\*([^*]+)\*\*$/.exec(joined);
      if (phrase) {
        out.push(`<p class="phrase">${inline(phrase[1])}</p>`);
        continue;
      }
      const lead = /^\*\*([^*]+)\*\*/.exec(joined);
      if (lead && lead[1] in style.callouts) usedStyleKeys.add(`callouts:${lead[1]}`);
      const variant = (lead && style.callouts[lead[1]]) ?? "note";
      out.push(`<div class="callout ${variant}">`);
      out.push(`<p>${inline(joined)}</p>`);
      out.push("</div>");
      continue;
    }

    // Table ---------------------------------------------------------------
    if (line.startsWith("|")) {
      const rows: string[][] = [];
      while (i < lines.length && lines[i].startsWith("|")) {
        rows.push(lines[i].slice(1, -1).split("|").map((cell) => cell.trim()));
        i += 1;
      }
      const [header, , ...body] = rows;
      const head2 = header.map((cell) => `<th>${inline(cell)}</th>`).join("");
      const bodyHtml = body
        .map((row) => `<tr>${row.map((cell) => `<td>${inline(cell)}</td>`).join("")}</tr>`)
        .join("");
      out.push(
        `<div class="table-wrap"><table><thead><tr>${head2}</tr></thead>`
        + `<tbody>${bodyHtml}</tbody></table></div>`,
      );
      continue;
    }

    // Lists ---------------------------------------------------------------
    const bullet = /^(\s*)([-*]|\d+\.)\s+(.*)$/.exec(line);
    if (bullet && bullet[1] === "") {
      const ordered = /\d/.test(bullet[2]);
      const startAt = ordered ? Number.parseInt(bullet[2], 10) : 1;
      const items: string[][] = [];
      while (i < lines.length) {
        const start = /^([-*]|\d+\.)\s+(.*)$/.exec(lines[i]);
        if (start) {
          items.push([start[2]]);
          i += 1;
          continue;
        }
        if (!lines[i].trim()) {
          // A blank line only ends the list if the next line is not indented continuation.
          const next = lines[i + 1] ?? "";
          if (!/^\s{2,}\S/.test(next) && !/^([-*]|\d+\.)\s+/.test(next)) break;
          if (items.length) items[items.length - 1].push("");
          i += 1;
          continue;
        }
        if (/^\s{2,}\S/.test(lines[i]) && items.length) {
          items[items.length - 1].push(lines[i].replace(/^\s{3}/, ""));
          i += 1;
          continue;
        }
        break;
      }
      const rendered = items.map((item) => {
        const [first, ...rest] = item;
        const tail = rest.join("\n").trim()
          ? renderBlocks(dedent(rest), style, context)
          : "";
        // A checklist item draws its own box, so it gets no bullet beside it.
        const check = first.startsWith("☐") ? ` class="check"` : "";
        return `<li${check}>${inline(first)}${tail}</li>`;
      });
      const listTag = ordered ? "ol" : "ul";
      const startAttribute = ordered && startAt !== 1 ? ` start="${startAt}"` : "";
      out.push(`<${listTag}${startAttribute}>${rendered.join("")}</${listTag}>`);
      continue;
    }

    // Paragraph -----------------------------------------------------------
    const para: string[] = [];
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i])) {
      para.push(lines[i].trim());
      i += 1;
    }
    const text = para.join(" ");
    out.push(`<p>${inline(text)}</p>`);
  }

  return out.join("\n");
}

function isBlockStart(line: Line): boolean {
  return /^(#{2,4}\s|---\s*$|>|\||!\[)/.test(line) || isFence(line)
    || /^([-*]|\d+\.)\s+/.test(line);
}

function dedent(lines: Line[]): Line[] {
  return lines.map((line) => line.replace(/^\s{0,3}/, ""));
}

/* -------------------------------------------------------------------- parts */

type Part = { number: number; title: string; lines: Line[] };

function splitParts(markdown: string): { preamble: Line[]; parts: Part[] } {
  const lines = markdown.split("\n");
  const preamble: Line[] = [];
  const parts: Part[] = [];
  let current: Part | null = null;

  for (const line of lines) {
    const head = /^# PART (\d+) — (.*)$/.exec(line);
    if (head) {
      current = { number: Number(head[1]), title: head[2], lines: [] };
      parts.push(current);
      continue;
    }
    if (/^#\s|^## Client Setup Guide$/.test(line) && !current) continue;
    (current ? current.lines : preamble).push(line);
  }

  for (const part of parts) trimRules(part.lines);
  trimRules(preamble);
  return { preamble, parts };
}

/**
 * A doubled `---` marks a part boundary: it is a page break between sections, not a rule the
 * reader sees. A single trailing `---` is an ordinary closing rule and is kept.
 */
function trimRules(lines: Line[]): void {
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  let rules = 0;
  while (lines.length && /^---\s*$/.test(lines[lines.length - 1])) {
    lines.pop();
    rules += 1;
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  }
  if (rules === 1) lines.push("---");
  while (lines.length && (!lines[0].trim() || /^---\s*$/.test(lines[0]))) lines.shift();
}

/** Remove any hand-written jump list. Navigation is generated from the real step headings. */
function dropJumpList(lines: Line[]): Line[] {
  const kept: Line[] = [];
  let skipping = false;
  for (const line of lines) {
    if (/^## Jump to a step\s*$/.test(line)) { skipping = true; continue; }
    if (skipping) {
      if (/^- \[Step \d+\./.test(line)) continue;
      if (/^---\s*$/.test(line)) { skipping = false; continue; }
      if (!line.trim()) continue;
      skipping = false;
    }
    kept.push(line);
  }
  while (kept.length && !kept[0].trim()) kept.shift();
  return kept;
}

function stepsForPart(lines: Line[], part: number): { id: string; n: string; title: string }[] {
  return lines.flatMap((line) => {
    const step = /^## Step (\d+)\.\s+(.*)$/.exec(line);
    if (!step) return [];
    return [{
      n: step[1],
      title: step[2],
      id: `part-${part}-step-${step[1]}-${slug(step[2])}`,
    }];
  });
}

function stepList(steps: { id: string; n: string; title: string }[]): string {
  return steps
    .map((s) => `<li><a href="#${s.id}"><span class="n">${s.n}</span><span class="t">${inline(s.title)}</span></a></li>`)
    .join("");
}

/* ------------------------------------------------------------------- output */

async function build(): Promise<string> {
  const markdown = await readFile(SOURCE, "utf8");
  const style = JSON.parse(await readFile(resolve(ROOT, "scripts/docs/sop-style.json"), "utf8")) as Style;
  const head = await readFile(resolve(ROOT, "scripts/docs/sop-head.html"), "utf8");
  const tail = await readFile(resolve(ROOT, "scripts/docs/sop-tail.html"), "utf8");
  await readScaledWidths(style);

  const { preamble, parts } = splitParts(markdown);
  const context = { step: 0, part: 0 };
  const sections: string[] = [renderBlocks(preamble, style, context)];

  const buttons = parts
    .map((part, index) =>
      `    <button role="tab" id="t${part.number}" aria-controls="tab${part.number}"`
      + ` aria-selected="${index === 0 ? "true" : "false"}">`
      + `<span>Part ${part.number}</span><span>${partName(part).tab}</span></button>`)
    .join("\n");

  sections.push(
    "\n  <nav class=\"tabs\" role=\"tablist\" aria-label=\"Guide sections\">\n"
    + buttons
    + "\n  </nav>\n",
  );

  for (const part of parts) {
    const lines = dropJumpList(part.lines);
    const steps = stepsForPart(lines, part.number);
    context.step = 0;
    context.part = part.number;
    const body = renderBlocks(lines, style, context);
    const nav = steps.length
      ? `<nav class="stepnav" aria-label="Steps"><p class="navlabel">Steps</p><ol>${stepList(steps)}</ol></nav>`
        + `<details class="stepjump"><summary>Jump to a step</summary><ol>${stepList(steps)}</ol></details>\n`
      : "";
    sections.push(
      `  <section class="tabpanel" id="tab${part.number}" role="tabpanel"`
      + ` aria-labelledby="t${part.number}"${part.number === 1 ? "" : " hidden"}>\n`
      + `    <div class="print-tab-title">Part ${part.number} &mdash; ${partName(part).printed}</div>\n`
      + `    ${nav}${body}\n  </section>\n`,
    );
  }

  const preambleHtml = sections[0] ? `  ${sections[0]}\n` : "";
  const html = head
    + preambleHtml
    + sections.slice(1).join("\n")
    + '\n  <div class="footer">\n    <p>Techify AI &middot; Cold Email System</p>\n  </div>\n\n</main>\n'
    + tail;

  assertNoOrphanStyleKeys(style);
  return inlineScreenshots(html);
}

/**
 * A style key that matched nothing is almost always a heading or callout whose wording moved.
 * Left alone it downgrades a warning to a note or drops an accent, which looks close enough to
 * right to survive review, so it stops the build instead.
 */
function assertNoOrphanStyleKeys(style: Style): void {
  const orphans = [
    ...Object.keys(style.accents).map((key) => `accents:${key}`),
    ...Object.keys(style.ids).map((key) => `ids:${key}`),
    ...Object.keys(style.callouts).map((key) => `callouts:${key}`),
  ].filter((key) => !usedStyleKeys.has(key));
  if (orphans.length === 0) return;
  throw new Error(
    "sop-style.json has entries that no longer match anything in the guide:\n"
    + orphans.map((key) => `  - ${key}`).join("\n")
    + "\nUpdate the key to the new wording, or remove it.",
  );
}

/** Keep a click-order badge inside the picture when its box touches the left or top edge. */
function badgeSide(annotation: { x: number; y: number }): string {
  if (annotation.x < 4) return ' data-side="right"';
  if (annotation.y < 5) return ' data-side="left"';
  return "";
}

function partName(part: Part): { tab: string; printed: string } {
  const name = PART_NAMES[part.number];
  if (!name) throw new Error(`No tab name is configured for Part ${part.number}`);
  return name;
}

/** Pixel widths of the scaled screenshots, read from their PNG headers before rendering. */
const naturalWidths = new Map<string, number>();

function pngWidth(file: string): number {
  const width = naturalWidths.get(file);
  if (width === undefined) throw new Error(`No width was read for scaled screenshot ${file}`);
  return width;
}

async function readScaledWidths(style: Style): Promise<void> {
  for (const [file, entry] of Object.entries(style.screenshots ?? {})) {
    if (!entry.scale) continue;
    const data = await readFile(resolve(SHOTS, file));
    naturalWidths.set(file, new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(16));
  }
}

/** The published page carries its screenshots inside it, so it survives being emailed on its own. */
async function inlineScreenshots(html: string): Promise<string> {
  const files = [...html.matchAll(/src="screenshots\/([^"]+)"/g)].map((m) => m[1]);
  let out = html;
  for (const file of new Set(files)) {
    const data = await readFile(resolve(SHOTS, file));
    out = out.replace(
      new RegExp(`src="screenshots/${file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`, "g"),
      `src="data:image/png;base64,${Buffer.from(data).toString("base64")}"`,
    );
  }
  return out;
}

async function main(): Promise<void> {
  const check = process.argv.includes("--check");
  const targets: [string, string][] = [[OUT_HTML, await build()]];

  if (check) {
    const stale: string[] = [];
    for (const [path, expected] of targets) {
      const actual = await readFile(path, "utf8").catch(() => null);
      if (actual !== expected) stale.push(basename(path));
    }
    if (stale.length) {
      process.stderr.write(
        `The published SOP no longer matches the source:\n`
        + stale.map((name) => `  - ${name}\n`).join("")
        + `Run: npm run docs:sop\n`,
      );
      process.exitCode = 1;
      return;
    }
    process.stdout.write("SOP: the published HTML matches the source.\n");
    return;
  }

  for (const [path, contents] of targets) await writeFile(path, contents, { encoding: "utf8" });
  process.stdout.write(
    `SOP rebuilt from ${basename(SOURCE)}:\n`
    + targets.map(([path]) => `  - ${basename(path)}\n`).join(""),
  );
}

void main();
