export function style(code: number, text: string): string {
  return `\x1b[${code}m${text}\x1b[0m`;
}

/** Titles and prompts come from files and models, so they must not reach the terminal as escape codes. */
export function plainText(text: string): string {
  return text.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").trim();
}

const graphemes = new Intl.Segmenter();
const WIDE =
  /^(?:\p{Emoji_Presentation}|.*\ufe0f|[\u1100-\u115f\u2e80-\u303e\u3041-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]|[\u{20000}-\u{3fffd}])/u;

function splitCells(text: string): Array<{ char: string; width: number }> {
  return [...graphemes.segment(text)].map(({ segment: char }) => ({ char, width: WIDE.test(char) ? 2 : 1 }));
}

/** Terminal columns of a text without escape codes. */
export function textWidth(text: string): number {
  return splitCells(text).reduce((sum, cell) => sum + cell.width, 0);
}

export function truncate(text: string, width: number): string {
  if (textWidth(text) <= width) return text;
  let result = "";
  let used = 0;
  for (const { char, width: w } of splitCells(text)) {
    if (used + w > width - 1) break;
    result += char;
    used += w;
  }
  return width > 0 ? `${result}…` : "";
}

/** Exactly `width` columns. */
export function fit(text: string, width: number): string {
  const cut = truncate(text, width);
  return cut + " ".repeat(Math.max(0, width - textWidth(cut)));
}

/** At most `maxLines` lines. The last one is cut off if there is more. */
export function wrap(text: string, width: number, maxLines: number): string[] {
  const lines: string[] = [];
  let rest = text;
  while (rest && lines.length < maxLines - 1 && textWidth(rest) > width) {
    let end = 0;
    let used = 0;
    let lastSpace = 0;
    for (const { char, width: w } of splitCells(rest)) {
      if (used + w > width) break;
      if (char === " ") lastSpace = end;
      end += char.length;
      used += w;
    }
    if (rest[end] === " ") lastSpace = end;
    const cut = lastSpace || Math.max(end, 1);
    lines.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
  }
  if (rest) lines.push(truncate(rest, width));
  return lines;
}

/** A line of styled pieces that knows its width, so that borders and columns line up. */
export class Line {
  private text = "";
  width = 0;

  add(text: string, ...codes: number[]): this {
    this.text += codes.length > 0 ? `\x1b[${codes.join(";")}m${text}\x1b[0m` : text;
    this.width += textWidth(text);
    return this;
  }

  /** Fills up to a column. */
  to(column: number, filler = " ", ...codes: number[]): this {
    return column > this.width ? this.add(filler.repeat(column - this.width), ...codes) : this;
  }

  append(line: Line): this {
    this.text += line.text;
    this.width += line.width;
    return this;
  }

  toString(): string {
    return this.text;
  }
}
