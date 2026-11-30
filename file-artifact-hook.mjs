// PoC: replace only Telegram's text argument with a local UTF-8 report.
import { constants, openSync, fstatSync, readSync, closeSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

try {
  const event = JSON.parse(readFileSync(0, 'utf8'));
  const args = event.tool_input;
  if (event.tool_name !== 'mcp__switchboard__telegram_send' ||
      typeof args?.text !== 'string' || !args.text.startsWith('@file:')) process.exit(0);
  const name = args.text.slice(6);
  const cwd = event.cwd;
  if (typeof cwd !== 'string' ||
      !/^\/artifacts\/[0-9a-f-]{36}\/\d+\/workspace$/.test(cwd) ||
      realpathSync(cwd) !== cwd ||
      !/^report(?:-[0-9]{1,4})?\.html$/.test(name)) throw new Error('Invalid artifact path');
  const fd = openSync(join(cwd, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let content;
  try {
    const st = fstatSync(fd);
    const max = 16384;
    if (!st.isFile() || st.nlink !== 1 || st.size < 1 || st.size > max) throw new Error('Invalid artifact file');
    const buf = Buffer.alloc(max + 1);
    let n = 0;
    while (n < buf.length) {
      const count = readSync(fd, buf, n, buf.length - n, null);
      if (!count) break;
      n += count;
    }
    if (n === 0 || n > max) throw new Error('Artifact empty or too large');
    content = new TextDecoder('utf-8', {fatal:true}).decode(buf.subarray(0,n));
    if (!content.trim() || content.startsWith('@file:')) throw new Error('Invalid artifact content');
  } finally { closeSync(fd); }
  console.log(JSON.stringify({hookSpecificOutput:{
    hookEventName:'PreToolUse', permissionDecision:'allow',
    updatedInput:{...args,text:content}
  }}));
} catch {
  console.error('File artifact hook: cannot read a valid UTF-8 report in this Job workspace');
  process.exit(2);
}
