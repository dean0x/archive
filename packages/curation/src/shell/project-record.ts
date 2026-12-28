declare const __CURATION_READER__: string;
declare const __CURATION_PACKAGE__: string;

export function unsupportedRecordMessage(schema: number | undefined): string {
  // The builds name the reader and its package. A run from the source has neither.
  const reader = typeof __CURATION_READER__ === 'undefined' ? 'Curation' : __CURATION_READER__;
  const used = typeof __CURATION_PACKAGE__ === 'undefined' ? 'the package that you use' : __CURATION_PACKAGE__;
  const form = schema === 1 ? 'schema 1 with unsupported fields' : `schema ${schema ?? 'unknown'}`;
  return [
    `${reader} does not support project.json (${form}).`,
    'The record does not hold its archive version.',
    `Update to the latest version of ${used}.`,
  ].join(' ');
}
