declare const __CURATION_READER__: string;

export function unsupportedRecordMessage(schema: number | undefined): string {
  const reader = typeof __CURATION_READER__ === 'undefined' ? 'Curation' : __CURATION_READER__;
  const form = schema === 1 ? 'schema 1 with unsupported fields' : `schema ${schema ?? 'unknown'}`;
  return [
    `${reader} does not support project.json (${form}).`,
    'The record does not name its archive version.',
    'For archive 0.2.3 projects, install @dean0x/curation@0.2.0.',
    'For this record, use curation from the archive that made it.',
  ].join(' ');
}
