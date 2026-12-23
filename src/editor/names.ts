export function numberedName(base: string, names: ReadonlySet<string>, first = 1): string {
  let n = first;
  while (names.has(`${base} ${n}`)) n++;
  return `${base} ${n}`;
}

export function copyName(original: string, names: ReadonlySet<string>): string {
  const base = original.replace(/ copy(?: \d+)?$/, '') + ' copy';
  return names.has(base) ? numberedName(base, names, 2) : base;
}
