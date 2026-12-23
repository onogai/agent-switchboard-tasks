import {writeFileSync} from 'node:fs';

// Preserve existing compiled and container command paths.
for (const name of ['server', 'executor', 'executor-control', 'connection-maintenance']) {
  writeFileSync(`dist/${name}.js`, `import './src/${name}.js';\n`);
}
