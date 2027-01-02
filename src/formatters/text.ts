import {
  sortDiagnostics,
  type Diagnostic,
  type DiagnosticSeverity,
} from "../diagnostics/types.js";

export interface FormatOptions {
  /** ANSI colors. The CLI enables this only on a TTY without NO_COLOR. */
  color?: boolean;
  /** Panel width in columns. Defaults to 88, clamped to 60–100. */
  width?: number;
  /** Shown in the summary header when provided. */
  sourceFileCount?: number;
  /** Shown in the summary header when provided. */
  durationMs?: number;
}

const SEVERITY_SYMBOL: Record<DiagnosticSeverity, string> = {
  error: "✖",
  warning: "⚠",
  info: "ℹ",
};

const SEVERITY_COLOR: Record<DiagnosticSeverity, string> = {
  error: "\u001b[31m",
  warning: "\u001b[33m",
  info: "\u001b[36m",
};

const BOLD = "\u001b[1m";
const DIM = "\u001b[2m";
const GREEN = "\u001b[32m";
const CYAN = "\u001b[36m";
const YELLOW = "\u001b[33m";
const MAGENTA = "\u001b[35m";

// Distinct label colors so panels scan quickly: evidence is neutral
// context, fix is the action, note is the caveat, confidence is meta.
const LABEL_COLOR: Record<string, string> = {
  "Evidence:": CYAN,
  "Fix:": GREEN,
  "Note:": YELLOW,
  "Confidence:": MAGENTA,
  "Intents:": CYAN,
  "Permissions:": GREEN,
};
const RESET = "\u001b[0m";
const ANSI_PATTERN = /\u001b\[[0-9;]*m/g;
// C0/C1 control characters (including ESC) other than tab/newline.
const CONTROL_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

const LABEL_WIDTH = 12; // "Permissions:" is the longest label.

type Paint = (code: string, text: string) => string;

interface DiagnosticGroup {
  representative: Diagnostic;
  locations: Diagnostic[];
}

/**
 * Strip terminal control characters from untrusted text (file paths,
 * triggers, messages) so a crafted path cannot inject ANSI escapes or
 * move the cursor. Tabs and newlines become single spaces.
 */
export function sanitizeText(text: string): string {
  return text.replace(CONTROL_PATTERN, "").replace(/[\t\r\n]+/g, " ");
}

/**
 * Display width in terminal columns: East Asian wide/fullwidth and
 * emoji code points count 2, combining marks, variation selectors, and
 * zero-width joiners count 0, everything else counts 1.
 */
export function displayWidth(text: string): number {
  let width = 0;
  for (const char of text.replace(ANSI_PATTERN, "")) {
    width += charWidth(char.codePointAt(0) as number);
  }
  return width;
}

function charWidth(code: number): number {
  if (
    code === 0x200d || // zero-width joiner
    (code >= 0xfe00 && code <= 0xfe0f) || // variation selectors
    (code >= 0x0300 && code <= 0x036f) || // combining diacriticals
    (code >= 0x0483 && code <= 0x0489) ||
    (code >= 0x0591 && code <= 0x05bd) ||
    code === 0x05bf ||
    (code >= 0x05c1 && code <= 0x05c2) ||
    (code >= 0x05c4 && code <= 0x05c7) ||
    (code >= 0x0610 && code <= 0x061a) ||
    (code >= 0x064b && code <= 0x065f) ||
    code === 0x0670 ||
    (code >= 0x06d6 && code <= 0x06dc) ||
    (code >= 0x0e31 && code <= 0x0e3a) ||
    (code >= 0x0e47 && code <= 0x0e4e) ||
    (code >= 0x1ab0 && code <= 0x1aff) ||
    (code >= 0x1dc0 && code <= 0x1dff) ||
    (code >= 0x20d0 && code <= 0x20ff) ||
    (code >= 0xfe20 && code <= 0xfe2f)
  ) {
    return 0;
  }
  if (
    (code >= 0x1100 && code <= 0x115f) || // Hangul Jamo
    (code >= 0x2e80 && code <= 0x303e) || // CJK radicals, ideographic desc.
    (code >= 0x3041 && code <= 0x33ff) || // Hiragana..CJK compat
    (code >= 0x3400 && code <= 0x4dbf) || // CJK ext A
    (code >= 0x4e00 && code <= 0x9fff) || // CJK unified
    (code >= 0xa000 && code <= 0xa4cf) || // Yi
    (code >= 0xac00 && code <= 0xd7a3) || // Hangul syllables
    (code >= 0xf900 && code <= 0xfaff) || // CJK compat ideographs
    (code >= 0xfe10 && code <= 0xfe19) ||
    (code >= 0xfe30 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) || // fullwidth forms
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f300 && code <= 0x1f64f) || // emoji
    (code >= 0x1f900 && code <= 0x1f9ff) ||
    (code >= 0x1fa70 && code <= 0x1faff) ||
    (code >= 0x20000 && code <= 0x2fffd) ||
    (code >= 0x30000 && code <= 0x3fffd) ||
    code === 0x26a0 || // ⚠ renders wide with VS16 / in most terminals
    code === 0x2139 // ℹ
  ) {
    return 2;
  }
  return 1;
}

/** Split a word into chunks of at most `width` display columns. */
function hardWrapWord(word: string, width: number): string[] {
  if (displayWidth(word) <= width) {
    return [word];
  }
  const chunks: string[] = [];
  let current = "";
  let currentWidth = 0;
  for (const char of word) {
    const charW = charWidth(char.codePointAt(0) as number);
    if (currentWidth + charW > width && current.length > 0) {
      chunks.push(current);
      current = char;
      currentWidth = charW;
    } else {
      current += char;
      currentWidth += charW;
    }
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

/**
 * Wrap prose to `width` display columns. Words longer than the width
 * (URLs, long paths) are hard-wrapped so no line ever exceeds it.
 */
export function wrapText(text: string, width: number): string[] {
  const words = sanitizeText(text)
    .split(/\s+/)
    .filter((word) => word.length > 0)
    .flatMap((word) => hardWrapWord(word, width));
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    if (current.length === 0) {
      current = word;
    } else if (displayWidth(current) + 1 + displayWidth(word) <= width) {
      current += ` ${word}`;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current.length > 0 || lines.length === 0) {
    lines.push(current);
  }
  return lines;
}

/**
 * Human-readable terminal output.
 *
 * Each distinct finding is a rounded panel: severity-colored border and
 * title, locations, then aligned Evidence/Fix/Note/Confidence fields.
 * Identical findings (same rule, trigger, message, evidence, fix, note)
 * collapse into one panel listing every location. A summary header
 * comes first, so the result is visible before scrolling. Colors only
 * when requested (TTY), never in pipes or CI logs; panels stay readable
 * without them. No line exceeds the panel width (clamped to 60–100).
 */
export function formatDiagnostics(
  diagnostics: readonly Diagnostic[],
  options: FormatOptions = {},
): string {
  const color = options.color ?? false;
  // Sanitize API-supplied numbers: a NaN/Infinity width would corrupt
  // every panel border, and non-finite or negative counts/durations
  // would print nonsense in the summary. Invalid values fall back to
  // the default width or are omitted from the summary entirely.
  const width =
    options.width !== undefined && Number.isFinite(options.width)
      ? Math.min(100, Math.max(60, Math.floor(options.width)))
      : 88;
  const paint: Paint = (code, text) =>
    color ? `${code}${text}${RESET}` : text;

  const meta: string[] = [];
  if (
    options.sourceFileCount !== undefined &&
    Number.isFinite(options.sourceFileCount) &&
    options.sourceFileCount >= 0
  ) {
    const sourceFileCount = Math.floor(options.sourceFileCount);
    meta.push(
      `${sourceFileCount} file${sourceFileCount === 1 ? "" : "s"} scanned`,
    );
  }
  if (
    options.durationMs !== undefined &&
    Number.isFinite(options.durationMs) &&
    options.durationMs >= 0
  ) {
    meta.push(formatDuration(options.durationMs));
  }
  const metaText = meta.length > 0 ? ` · ${meta.join(" · ")}` : "";

  if (diagnostics.length === 0) {
    const line = `✓ No findings.${metaText}`;
    return `${wrapText(line, width)
      .map((part) =>
        part.startsWith("✓")
          ? `${paint(GREEN, "✓")} ${paint(BOLD, part.slice(2))}`
          : paint(DIM, part),
      )
      .join("\n")}\n`;
  }

  const counts = { error: 0, warning: 0, info: 0 };
  for (const diagnostic of diagnostics) {
    counts[diagnostic.severity] += 1;
  }
  const plural = (count: number, noun: string) =>
    noun === "info" || count === 1
      ? `${count} ${noun}`
      : `${count} ${noun}s`;
  const summaryParts: string[] = [];
  if (counts.error > 0) {
    summaryParts.push(`✖ ${plural(counts.error, "error")}`);
  }
  if (counts.warning > 0) {
    summaryParts.push(`⚠ ${plural(counts.warning, "warning")}`);
  }
  if (counts.info > 0) {
    summaryParts.push(`ℹ ${plural(counts.info, "info")}`);
  }
  const summaryPlain =
    `${plural(diagnostics.length, "finding")}  ${summaryParts.join("  ")}` +
    metaText;
  const summary = (
    displayWidth(summaryPlain) <= width
      ? [summaryPlain]
      : wrapText(summaryPlain, width)
  )
    .map((line) => paint(BOLD, line))
    .join("\n");

  const groups = groupDiagnostics(sortDiagnostics(diagnostics));
  const panels = groups.map((group) => formatPanel(group, width, paint));
  const conclusion = formatConclusion(diagnostics, width, paint);

  return conclusion === undefined
    ? `${summary}\n\n${panels.join("\n\n")}\n`
    : `${summary}\n\n${panels.join("\n\n")}\n\n${conclusion}\n`;
}

function formatDuration(durationMs: number): string {
  if (durationMs < 1000) {
    return `${Math.round(durationMs)}ms`;
  }
  return `${(durationMs / 1000).toFixed(1)}s`;
}

function groupDiagnostics(
  diagnostics: readonly Diagnostic[],
): DiagnosticGroup[] {
  const groups = new Map<string, DiagnosticGroup>();
  for (const diagnostic of diagnostics) {
    const key = [
      diagnostic.ruleId,
      diagnostic.category,
      diagnostic.severity,
      diagnostic.confidence,
      diagnostic.trigger ?? "",
      diagnostic.message,
      diagnostic.evidence ?? "",
      diagnostic.remediation ?? "",
      diagnostic.limitation ?? "",
    ].join("\u0000");
    const existing = groups.get(key);
    if (existing !== undefined) {
      existing.locations.push(diagnostic);
    } else {
      groups.set(key, {
        representative: diagnostic,
        locations: [diagnostic],
      });
    }
  }
  // Errors first, then warnings, then info; stable within a severity
  // because the input was fully sorted before grouping.
  const severityRank: Record<DiagnosticSeverity, number> = {
    error: 0,
    warning: 1,
    info: 2,
  };
  return [...groups.values()].sort(
    (a, b) =>
      severityRank[a.representative.severity] -
      severityRank[b.representative.severity],
  );
}

function formatPanel(
  group: DiagnosticGroup,
  width: number,
  paint: Paint,
): string {
  const diagnostic = group.representative;
  const borderColor = SEVERITY_COLOR[diagnostic.severity];
  const border = (text: string) => paint(borderColor, text);
  const innerWidth = width - 4; // "│ " + content + " │"

  const count =
    group.locations.length > 1 ? ` (×${group.locations.length})` : "";
  const title = sanitizeText(
    `${SEVERITY_SYMBOL[diagnostic.severity]} [${diagnostic.ruleId}] ` +
      `${diagnostic.message}${count}`,
  );
  const lines: string[] = [];
  // Title on the top border when it fits; otherwise a plain top border
  // and the wrapped title as the first panel lines.
  if (displayWidth(title) + 5 <= width) {
    const titleText = `─ ${title} `;
    const topFill = Math.max(0, width - 3 - displayWidth(titleText));
    lines.push(
      `${border("╭")}${border("─")}${paint(borderColor, titleText)}${border("─".repeat(topFill))}${border("╮")}`,
    );
  } else {
    lines.push(`${border("╭")}${border("─".repeat(width - 2))}${border("╮")}`);
    for (const line of wrapText(title, innerWidth)) {
      lines.push(panelLine(paint(BOLD, line), innerWidth, border));
    }
  }

  for (const location of group.locations) {
    const where = sanitizeText(
      `${location.location.path}:${location.location.startLine}:${location.location.startColumn}`,
    );
    const trigger =
      location.trigger !== undefined
        ? `  ${sanitizeText(location.trigger)}`
        : "";
    const locationText = `${where}${trigger}`;
    const locationLines =
      displayWidth(locationText) <= innerWidth
        ? [locationText]
        : wrapText(locationText, innerWidth);
    for (const line of locationLines) {
      lines.push(panelLine(paint(DIM, line), innerWidth, border));
    }
  }
  lines.push(panelLine("", innerWidth, border));

  const fields: [string, string | undefined][] = [
    ["Evidence:", diagnostic.evidence],
    ["Fix:", diagnostic.remediation],
    ["Note:", diagnostic.limitation],
    ["Confidence:", diagnostic.confidence],
  ];
  for (const [label, value] of fields) {
    if (value === undefined) {
      continue;
    }
    for (const line of wrapField(label, value, innerWidth, paint)) {
      lines.push(panelLine(line, innerWidth, border));
    }
  }

  lines.push(`${border("╰")}${border("─".repeat(width - 2))}${border("╯")}`);
  return lines.join("\n");
}

function panelLine(
  content: string,
  innerWidth: number,
  border: (text: string) => string,
): string {
  const padding = Math.max(0, innerWidth - displayWidth(content));
  return `${border("│")} ${content}${" ".repeat(padding)} ${border("│")}`;
}

function wrapField(
  label: string,
  value: string,
  width: number,
  paint: Paint,
): string[] {
  const indent = " ".repeat(LABEL_WIDTH + 1);
  const textWidth = width - LABEL_WIDTH - 1;
  return wrapText(value, textWidth).map((line, index) =>
    index === 0
      ? `${paint(LABEL_COLOR[label] ?? DIM, label.padEnd(LABEL_WIDTH))} ${line}`
      : `${indent}${line}`,
  );
}

const PRIVILEGED_INTENTS = new Set([
  "GuildMembers",
  "GuildPresences",
  "MessageContent",
]);

/**
 * Closing summary so users do not have to read every panel to learn
 * what to configure: missing intents to add and required permissions,
 * deduplicated, with any-of alternatives kept as alternatives rather
 * than flattened into definite requirements. Derived only from the
 * findings themselves; unknown/dynamic findings contribute nothing.
 */
function formatConclusion(
  diagnostics: readonly Diagnostic[],
  width: number,
  paint: Paint,
): string | undefined {
  const intents = new Set<string>();
  const intentAlternatives = new Set<string>();
  const permissions = new Set<string>();
  const permissionAlternatives = new Set<string>();
  for (const diagnostic of diagnostics) {
    const intent = /^Missing Gateway intent: (?:one of )?(.+)$/.exec(
      diagnostic.message,
    );
    if (intent !== null) {
      const names = (intent[1] as string).split(", ");
      if (names.length === 1) {
        intents.add(names[0] as string);
      } else {
        intentAlternatives.add(names.join(" or "));
      }
      continue;
    }
    const permission = /^Required bot permission: (?:one of )?(.+)$/.exec(
      diagnostic.message,
    );
    if (permission !== null) {
      const names = (permission[1] as string).split(", ");
      if (names.length === 1) {
        permissions.add(names[0] as string);
      } else {
        permissionAlternatives.add(names.join(" or "));
      }
    }
  }
  // A definite requirement wins over the same name inside an any-of.
  for (const name of intents) {
    for (const alternative of [...intentAlternatives]) {
      if (alternative.split(" or ").includes(name)) {
        intentAlternatives.delete(alternative);
      }
    }
  }
  for (const name of permissions) {
    for (const alternative of [...permissionAlternatives]) {
      if (alternative.split(" or ").includes(name)) {
        permissionAlternatives.delete(alternative);
      }
    }
  }
  if (
    intents.size === 0 &&
    intentAlternatives.size === 0 &&
    permissions.size === 0 &&
    permissionAlternatives.size === 0
  ) {
    return undefined;
  }

  const innerWidth = width - 4;
  const border = (text: string) => paint(CYAN, text);
  const lines: string[] = [];
  const titleText = "─ Conclusion ";
  const topFill = Math.max(0, width - 3 - displayWidth(titleText));
  lines.push(
    `${border("╭")}${border("─")}${paint(`${BOLD}${CYAN}`, titleText)}${border("─".repeat(topFill))}${border("╮")}`,
  );

  const section = (label: string, values: string[], color: string) => {
    if (values.length === 0) {
      return;
    }
    for (const line of wrapField(label, values.join(", "), innerWidth, paint)) {
      lines.push(panelLine(line, innerWidth, border));
    }
    void color;
  };
  const sorted = (values: Set<string>) => [...values].sort();
  section(
    "Intents:",
    [
      ...sorted(intents).map((name) =>
        PRIVILEGED_INTENTS.has(name) ? `${name} (privileged)` : name,
      ),
      ...sorted(intentAlternatives).map((alt) => `one of ${alt}`),
    ],
    CYAN,
  );
  section(
    "Permissions:",
    [
      ...sorted(permissions),
      ...sorted(permissionAlternatives).map((alt) => `one of ${alt}`),
    ],
    GREEN,
  );
  if ([...intents].some((name) => PRIVILEGED_INTENTS.has(name))) {
    for (const line of wrapField(
      "Note:",
      "Privileged intents must also be enabled in the Discord Developer Portal. Permissions are code-level requirements; live roles and channel overwrites are not verified.",
      innerWidth,
      paint,
    )) {
      lines.push(panelLine(line, innerWidth, border));
    }
  }
  lines.push(`${border("╰")}${border("─".repeat(width - 2))}${border("╯")}`);
  return lines.join("\n");
}
