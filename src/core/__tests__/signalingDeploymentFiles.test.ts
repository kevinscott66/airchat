import fs from 'fs';
import path from 'path';

// A server can pass its source tests but fail to start if a local runtime
// dependency is omitted from the explicit production package whitelist.
test('signaling deployment includes the local runtime dependency closure', () => {
  const root = path.resolve(__dirname, '../../..');
  const script = fs.readFileSync(path.join(root, 'scripts/deploy-server.sh'), 'utf8');
  const files = script.match(/signaling\)[\s\S]*?FILES=\(([^)]+)\)/)?.[1].split(/\s+/) ?? [];
  expect(files).toContain('index.js');
  const pending = ['index.js'];
  const seen = new Set<string>();
  while (pending.length) {
    const file = pending.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    expect(files).toContain(file);
    const source = fs.readFileSync(path.join(root, 'signaling-server', file), 'utf8');
    for (const match of source.matchAll(/require\(['"](\.\.?\/[^'"]+)['"]\)/g)) {
      const dependency = path.posix.normalize(path.posix.join(path.posix.dirname(file), match[1]));
      pending.push(path.posix.extname(dependency) ? dependency : `${dependency}.js`);
    }
  }
});
