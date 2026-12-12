/**
 * Where a stage is recorded, and how errors are printed. No network and no
 * signing library, so both the Base and the TRON scripts can use it.
 */
import fs from 'fs';
import path from 'path';
import { Env, StageManifest, manifestRoot, stageManifestPath } from '../../utils/tron-entry-config';

export const REPO_ROOT = path.resolve(__dirname, '..', '..');

export function manifestFile(env: Env, stage: string): string {
  return stageManifestPath(manifestRoot(env, REPO_ROOT), stage);
}

export function readManifest(env: Env, stage: string): StageManifest {
  const file = manifestFile(env, stage);
  if (!fs.existsSync(file)) return { stage };
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8')) as StageManifest;
  if (manifest.stage !== stage) throw new Error(`${file} records stage "${manifest.stage}", not "${stage}"`);
  return manifest;
}

export function writeManifest(env: Env, manifest: StageManifest): string {
  const file = manifestFile(env, manifest.stage);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(manifest, null, 2)}\n`);
  fs.renameSync(temporary, file);
  return file;
}

/** Removes anything that looks like a node URL from an error before it is printed: URLs can carry keys. */
export function printable(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/https?:\/\/[^\s"')]+/g, '[URL]');
}
