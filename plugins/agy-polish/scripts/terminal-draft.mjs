import { closeSync, openSync } from 'node:fs';
import { basename, dirname, isAbsolute } from 'node:path';
import { isatty } from 'node:tty';

function hasControllingTerminal() {
  // Hook stdin and stdout are pipes even when the host is interactive.
  let fd;
  try {
    fd = openSync(process.platform === 'win32' ? '\\\\.\\CONIN$' : '/dev/tty', 'r');
    return isatty(fd);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function showsTerminalDraft(artifactDirectoryPath, hasTerminal = hasControllingTerminal) {
  if (typeof artifactDirectoryPath !== 'string' || !isAbsolute(artifactDirectoryPath)) return false;
  const brain = dirname(artifactDirectoryPath);
  return basename(brain) === 'brain' && basename(dirname(brain)) === 'antigravity-cli' && hasTerminal();
}
