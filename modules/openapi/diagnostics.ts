// Diagnostics are the generator's only failure channel for document-addressable problems: a
// malformed route contract, an unsupported route shape, a schema that cannot be exported, or a
// reference that cannot be rebased. Configuration type errors are different - those are programmer
// errors and throw `TypeError` from `config.ts`, never a diagnostic.
//
// Everything here is deterministic: diagnostics are deduplicated and ASCII-sorted, so two runs over
// the same declarations produce byte-identical output (ready for snapshot tests and CI diffs).

import type {
  OpenAPIDiagnostic,
  OpenAPIDiagnosticCode,
  OpenAPIDiagnosticSeverity,
} from './types.js';

interface DiagnosticLocation {
  routeKey?: string;
  schemaId?: string;
  io?: 'input' | 'output';
  pointer?: string;
}

/** Code-unit comparison; `localeCompare` would make output depend on the host locale. */
function compareText(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function compareOptionalText(left: string | undefined, right: string | undefined): number {
  if (left === right) return 0;
  if (left === undefined) return -1;
  if (right === undefined) return 1;
  return compareText(left, right);
}

function createDiagnostic(
  code: OpenAPIDiagnosticCode,
  severity: OpenAPIDiagnosticSeverity,
  message: string,
  location: DiagnosticLocation = {},
): OpenAPIDiagnostic {
  return { code, severity, ...location, message };
}

function errorDiagnostic(
  code: OpenAPIDiagnosticCode,
  message: string,
  location: DiagnosticLocation = {},
): OpenAPIDiagnostic {
  return createDiagnostic(code, 'error', message, location);
}

function warningDiagnostic(
  code: OpenAPIDiagnosticCode,
  message: string,
  location: DiagnosticLocation = {},
): OpenAPIDiagnostic {
  return createDiagnostic(code, 'warning', message, location);
}

function diagnosticKey(diagnostic: OpenAPIDiagnostic): string {
  return [
    diagnostic.code,
    diagnostic.routeKey ?? '',
    diagnostic.schemaId ?? '',
    diagnostic.io ?? '',
    diagnostic.pointer ?? '',
    diagnostic.message,
  ].join('\u0000');
}

function compareDiagnostics(left: OpenAPIDiagnostic, right: OpenAPIDiagnostic): number {
  return (
    compareText(left.code, right.code) ||
    compareOptionalText(left.routeKey, right.routeKey) ||
    compareOptionalText(left.schemaId, right.schemaId) ||
    compareOptionalText(left.io, right.io) ||
    compareOptionalText(left.pointer, right.pointer) ||
    compareText(left.message, right.message)
  );
}

/** Deduplicates by every public field, then ASCII-sorts; never mutates the input. */
function finalizeDiagnostics(diagnostics: readonly OpenAPIDiagnostic[]): OpenAPIDiagnostic[] {
  const unique = new Map<string, OpenAPIDiagnostic>();

  for (const diagnostic of diagnostics) {
    unique.set(diagnosticKey(diagnostic), diagnostic);
  }

  return [...unique.values()].sort(compareDiagnostics);
}

function hasErrors(diagnostics: readonly OpenAPIDiagnostic[]): boolean {
  return diagnostics.some((diagnostic) => diagnostic.severity === 'error');
}

export type { DiagnosticLocation };
export {
  compareText,
  createDiagnostic,
  errorDiagnostic,
  finalizeDiagnostics,
  hasErrors,
  warningDiagnostic,
};
