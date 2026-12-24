import * as fs from 'node:fs/promises';

/** Splits a text into lines, without their line endings. */
export function splitLines(text: string): string[] {
  const lines = text.split(/\r?\n/);
  return lines.at(-1) === '' ? lines.slice(0, -1) : lines;
}

/**
 * Replaces the lines from start to the line before end. rv always sends LF and a
 * newline at the end, so the text itself decides about these two.
 */
export function replaceLines(text: string, start: number, end: number, replacement: string): string {
  const newline = /\r?\n/.exec(text)?.[0] ?? '\n';
  const complete = text === '' || text.endsWith('\n');
  const lines = (complete ? text : text + newline).match(/[^\n]*\n/g) ?? [];
  const result = [...lines.slice(0, start), replacement.replace(/\n/g, newline), ...lines.slice(end)].join('');
  return complete ? result : result.replace(/\r?\n$/, '');
}

/** Returns the text of a file. It is empty if the file does not exist. */
export async function readText(path: string): Promise<string> {
  try {
    return await fs.readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return '';
    }
    throw error;
  }
}

/** Returns a number with its noun, for example "1 change" or "2 changes". */
export function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}
