const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

export function assertName(name: string): string {
  if (!LABEL.test(name)) {
    throw new Error(
      `invalid name ${JSON.stringify(name)}: use 1-63 lowercase letters, digits or hyphens, not starting or ending with a hyphen`,
    );
  }
  return name;
}

export function assertManagedRecord(domain: string, record: string): string {
  const suffix = `.${domain}`;
  if (!record.endsWith(suffix) || !LABEL.test(record.slice(0, -suffix.length))) {
    throw new Error(`refusing to touch DNS record ${JSON.stringify(record)}: only <name>${suffix} is allowed`);
  }
  return record;
}

export const recordFor = (domain: string, name: string): string =>
  assertManagedRecord(domain, `${assertName(name)}.${domain}`);
