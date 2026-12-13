// node scripts/audit-unused.mjs — advisory only; never load plugin code or emit files.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = fileURLToPath(new URL('../', import.meta.url));
const absolute = file => path.join(root, file);
const read = file => fs.readFileSync(absolute(file), 'utf8');
const isTest = file => /(?:^|\/)(?:tests?|__tests__|fixtures)\/|\.(?:test|spec)\./.test(file);
const js = /\.[cm]?js$/;

function files(dir) {
  return fs.readdirSync(absolute(dir), { withFileTypes: true }).flatMap(entry => {
    const file = `${dir}/${entry.name}`;
    if (entry.isFile()) return [file];
    if (!entry.isDirectory() || ['node_modules', 'dist', 'build', 'vendor', 'coverage', '.git'].includes(entry.name)) return [];
    return files(file);
  }).sort();
}

// Text hits are evidence for review, not proof that a selector or binding is live.
function tokens(sources, dynamic) {
  const hits = new Map();
  for (const file of sources) {
    const text = read(file);
    for (const [word] of text.matchAll(/[\w$-]+/g)) {
      if (!hits.has(word)) hits.set(word, file);
    }
    if (dynamic) {
      for (const [, prefix] of text.matchAll(/([\w-]+-)(?:\$\{|['"]\s*\+)/g)) dynamic.set(prefix, file);
    }
  }
  return hits;
}

function auditCss(web, tests) {
  const dynamic = new Map();
  const live = tokens(web, dynamic);
  const seen = new Set();
  for (const file of files('web/css').filter(f => f.endsWith('.css'))) {
    const css = read(file).replace(/\/\*[\s\S]*?\*\//g, s => s.replace(/[^\n]/g, ' '));
    for (const block of css.matchAll(/(?<![^{};])[^{};]+(?=\{)/g)) {
      // Ignore quoted attribute values, decimals and declaration bodies.
      const selector = block[0].replace(/"[^"]*"|'[^']*'/g, s => ' '.repeat(s.length));
      for (const match of selector.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)) {
        const name = match[1];
        if (live.has(name) || seen.has(name)) continue;
        seen.add(name);
        const line = css.slice(0, block.index + match.index).split('\n').length;
        const prefix = [...dynamic.keys()].find(p => name.startsWith(p));
        const tag = name.startsWith('hljs-') ? 'dynamic highlight.js' : prefix ? `dynamic-prefix ${prefix}* in ${dynamic.get(prefix)}`
          : tests.has(name) ? `test-only text in ${tests.get(name)}` : 'candidate';
        console.log(`[${tag}] ${file}:${line} .${name}`);
      }
    }
  }
}

function auditEntries(manifests) {
  for (const file of manifests) {
    const manifest = JSON.parse(read(file));
    const entries = manifest.entries ?? (manifest.schemaVersion === 1 ? { session: 'index.mjs' } : {});
    const hooks = { ...entries };
    if (manifest.setup?.script) hooks.setup = manifest.setup.script;
    for (const [role, target] of Object.entries(hooks)) {
      const entry = path.posix.join(path.posix.dirname(file), target);
      const note = fs.existsSync(absolute(entry)) ? '' : ' (not present; check build output)';
      console.log(`[dynamic manifest] ${file} ${role} -> ${entry}${note}`);
    }
  }
}

function auditLocals(sources, tests) {
  // Only source-local diagnostics matter; avoid loading libraries and dependency trees.
  const program = ts.createProgram(sources.map(absolute), {
    allowJs: true, checkJs: true, noEmit: true, noUnusedLocals: true,
    noLib: true, noResolve: true, types: [], target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
  });
  const unused = new Set([6133, 6192, 6196, 6198, 6199]);
  for (const file of sources) {
    const source = program.getSourceFile(absolute(file));
    for (const diagnostic of program.getSemanticDiagnostics(source)) {
      if (!unused.has(diagnostic.code)) continue;
      const { start, length, messageText } = diagnostic;
      const { line, character } = source.getLineAndCharacterOfPosition(start);
      const hit = tests.get(source.text.slice(start, start + length));
      const tag = hit ? `candidate; test text in ${hit}` : 'candidate';
      console.log(`[${tag}] ${file}:${line + 1}:${character + 1} ${ts.flattenDiagnosticMessageText(messageText, ' ')}`);
    }
  }
}

try {
  const web = files('web');
  const plugins = files('examples/extensions');
  const all = [...web, ...plugins];
  const tests = tokens([...files('tests'), ...all.filter(isTest)].filter(f => /\.(?:[cm]?[jt]s|html)$/.test(f)));
  const sources = all.filter(f => js.test(f) && !isTest(f));
  console.log(`Advisory audit: ${sources.length} JS files. Verify dynamic usage before removing anything.`);
  auditEntries(plugins.filter(f => f.endsWith('/ashub-plugin.json') && !isTest(f)));
  auditCss(web.filter(f => !isTest(f) && (js.test(f) || f.endsWith('.html'))), tests);
  auditLocals(sources, tests);
} catch (error) {
  console.warn('[audit incomplete]', error.message);
}
