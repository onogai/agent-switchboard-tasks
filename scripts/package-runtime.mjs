import {mkdirSync, readFileSync, writeFileSync, rmSync} from 'node:fs';
import {resolve, relative, dirname, isAbsolute, sep} from 'node:path';
import ts from 'typescript';

const entrypoints = {
  api: ['server.js', 'executor-control.js'],
  executor: ['executor.js', 'connection-maintenance.js'],
};

const target = process.argv[2];
if (!Object.hasOwn(entrypoints, target)) {
  throw new Error('Usage: node scripts/package-runtime.mjs api|executor');
}
const root = resolve('dist');
const output = resolve('runtime-dist', target);
const modules = new Map();

function collect(file) {
  const name = relative(root, file);
  if (!name || isAbsolute(name) || name === '..' || name.startsWith('..' + sep) ||
      name.split(sep).includes('tests') || !name.endsWith('.js')) {
    throw new Error('Invalid runtime module: ' + name);
  }
  if (modules.has(name)) return;
  const source = readFileSync(file, 'utf8');
  modules.set(name, source);
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  function dependency(specifier) {
    if (!ts.isStringLiteralLike(specifier)) {
      throw new Error('Non-literal module dependency in ' + name);
    }
    const value = specifier.text;
    if (value.startsWith('./') || value.startsWith('../')) {
      collect(resolve(dirname(file), value));
    } else if (value.startsWith('/') || value.startsWith('file:') || value.startsWith('#')) {
      throw new Error('Unsupported runtime module specifier in ' + name + ': ' + value);
    }
  }
  function visit(node) {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      dependency(node.moduleSpecifier);
    }
    if (ts.isCallExpression(node) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
         (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      if (!node.arguments.length) throw new Error('Missing module specifier in ' + name);
      dependency(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
}

for (const entry of entrypoints[target]) collect(resolve(root, entry));
rmSync(output, {recursive: true, force: true});
for (const name of [...modules.keys()].sort()) {
  const destination = resolve(output, name);
  mkdirSync(dirname(destination), {recursive: true});
  writeFileSync(destination, modules.get(name), {mode: 0o644});
}
console.log(target + ': ' + modules.size + ' runtime modules staged');
