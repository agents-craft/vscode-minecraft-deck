// Copies the built sidecar where the extension looks for it: sidecar/bin/<platform>-<arch>/.
// `sidecar/target` is a build directory and never ships, so packaging needs this step.
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const exe = process.platform === 'win32' ? 'minesect-window.exe' : 'minesect-window';
const from = join('sidecar', 'target', 'release', exe);
if (!existsSync(from)) {
  console.error(`找不到 ${from}。先运行 npm run build:sidecar。`);
  process.exit(1);
}
const to = join('sidecar', 'bin', `${process.platform}-${process.arch}`);
mkdirSync(to, { recursive: true });
copyFileSync(from, join(to, exe));
console.log(`已复制到 ${join(to, exe)}`);
