// Private, in-process only. Never infer names from ls's formatted display text.
// Keep the normal listing and read paths unchanged for all other callers.
const files = ['ts','js'].flatMap(ext => {
  const ts=ext==='ts', base=(ts?'src':'dist')+'/agent/tools/';
  const add=(before,depth,...lines)=>({before,after:[before,...lines].join('\n'+' '.repeat(depth*(ts?2:4)))});
  return [
    {path:base+'ls.'+ext,hunks:[
      add('name: "ls",',2,'[Symbol.for("alpha.locate")]: true,'),
      add('const absPath = path.resolve(getCwd(), dirPath);',3,
        'const locate = Reflect.get(args, Symbol.for("alpha.locate"));',
        'if (args.alphaLocated === true && !locate) throw Error("Missing lookup guard");',
        'if (locate) return locate.list(absPath);'),
    ]},
    {path:base+'read-file.'+ext,hunks:[
      add('name: "read_file",',2,'[Symbol.for("alpha.locate")]: true,'),
      // External sync/restore can preserve mtime even after an atomic replacement.
      // Reuse the existing stat, not another read or an unbounded content cache.
      ...(ts ? [add('mtimeMs: number;',1,'version?: string;')] : []),
      add('const stat = await fs.stat(absPath);',4,'const version = [stat.dev, stat.ino, stat.size, stat.ctimeMs].join(":");'),
      add('prev.mtimeMs === stat.mtimeMs &&',6,'prev.version === version &&'),
      add('mtimeMs: stat.mtimeMs,',6,'version,'),
      add('const absPath = path.resolve(getCwd(), filePath);',3,
        'const locate = Reflect.get(args, Symbol.for("alpha.locate"));',
        'if (args.alphaLocated === true && !locate) throw Error("Missing lookup guard");',
        'if (locate && !locate.ready(absPath)) throw Error("Located file changed");'),
      {before:'const content = await fs.readFile(absPath, "utf-8");',
       after:`const content${ts?': string':''} = locate ? await locate.text(absPath) : await fs.readFile(absPath, "utf-8");`},
    ]},
  ];
});
module.exports={files};
