// Types for package.mjs (used by test/runPackaged.ts).
export function packageFiles(): string[];
export function vsixName(): string;
export function zip(entries: Array<{ name: string; data: Buffer }>, when?: Date): Buffer;
export function zipNames(buf: Buffer): string[];
export function buildPackage(options?: { build?: boolean }): { file: string; names: string[] };
