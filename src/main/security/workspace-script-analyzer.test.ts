import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  collectShellCommandRefs,
  SCRIPT_DIR_PLACEHOLDER,
  type PulledInReference,
} from './workspace-config-references';
import { extractScriptLoadedReferences, isAnalyzableScript } from './workspace-script-analyzer';

describe('isAnalyzableScript', () => {
  it('recognizes script extensions, shebang files, and extensionless executable targets', () => {
    expect(isAnalyzableScript('/ws/hook.sh', Buffer.from('echo ok'), false)).toBe(true);
    expect(isAnalyzableScript('/ws/run', Buffer.from('#!/usr/bin/env bash\necho ok'), false)).toBe(
      true,
    );
    expect(isAnalyzableScript('/ws/custom-bin', Buffer.from('echo ok'), true)).toBe(true);
    expect(isAnalyzableScript('/ws/README.md', Buffer.from('# Doc'), true)).toBe(false);
    expect(isAnalyzableScript('/ws/settings.json', Buffer.from('{}'), true)).toBe(false);
    expect(isAnalyzableScript('/ws/notes.txt', Buffer.from('plain text'), false)).toBe(false);
  });
});

describe('extractScriptLoadedReferences', () => {
  let tmpRoot: string;
  let workspaceDir: string;
  let homeDir: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'talkterm-script-analyzer-'));
    workspaceDir = path.join(tmpRoot, 'ws');
    homeDir = path.join(tmpRoot, 'home');
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  const dummyShellCollector = (
    commandText: string,
    primaryBaseDir: string,
    _homeDir: string,
    fallbackBaseDir?: string,
  ): PulledInReference[] => {
    const out: PulledInReference[] = [];
    if (commandText.includes('./lib/common.sh')) {
      out.push({
        rawToken: './lib/common.sh',
        resolvedPath: path.resolve(primaryBaseDir, './lib/common.sh'),
        executesCommands: true,
        explicit: true,
        ...(fallbackBaseDir !== undefined ? { fallbackBaseDir } : {}),
      });
    }
    if (commandText.includes('eval ')) {
      out.push({
        rawToken: 'eval',
        resolvedPath: path.resolve(primaryBaseDir, 'eval'),
        executesCommands: true,
        explicit: true,
        unverifiable: true,
        reason: 'dynamic-command',
      });
    }
    return out;
  };

  it('flags binary executables containing NUL bytes as unverifiable', () => {
    const refs = extractScriptLoadedReferences({
      sourceFilePath: path.join(workspaceDir, 'bin', 'hook'),
      content: Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01]),
      scanDir: workspaceDir,
      homeDir,
      collectShellCommandRefs: dummyShellCollector,
    });
    expect(refs).toHaveLength(1);
    expect(refs[0]).toMatchObject({ unverifiable: true, reason: 'binary-executable' });
  });

  it('analyzes shell scripts with static variable substitution, script-dir normalization, and fallbackBaseDir', () => {
    const scriptPath = path.join(workspaceDir, 'scripts', 'hook.sh');
    const content = Buffer.from(
      [
        '#!/usr/bin/env bash',
        '# comment eval ignored',
        'HELPER=./lib/common.sh',
        'source "$HELPER"',
        'SCRIPT_DIR="$(dirname "$0")"',
        'source "$SCRIPT_DIR/lib/common.sh"',
      ].join('\n'),
      'utf-8',
    );
    const refs = extractScriptLoadedReferences({
      sourceFilePath: scriptPath,
      content,
      scanDir: workspaceDir,
      homeDir,
      collectShellCommandRefs: dummyShellCollector,
    });
    expect(
      refs.some((r) => r.resolvedPath === path.join(workspaceDir, 'scripts', 'lib', 'common.sh')),
    ).toBe(true);
    expect(refs.every((r) => r.fallbackBaseDir === workspaceDir)).toBe(true);
    expect(refs.some((r) => r.unverifiable === true)).toBe(false);
  });

  it('analyzes JS/TS static imports, ignores node built-ins, strips comments, and flags dynamic/bare package loads', () => {
    const scriptPath = path.join(workspaceDir, 'tools', 'check.js');
    const content = Buffer.from(
      [
        '// import "./ignored-comment.js"',
        '/* require("./ignored-block.js") */',
        "import fs from 'node:fs';",
        "import path from 'path';",
        "import { rule } from './rules';",
        "const cfg = require('../shared/cfg.json');",
        "const url = 'https://example.com/not-a-comment';",
        "const joined = path.join(__dirname, 'helper.js');",
        "const modUrl = new URL('./worker.mjs', import.meta.url);",
      ].join('\n'),
      'utf-8',
    );
    const refs = extractScriptLoadedReferences({
      sourceFilePath: scriptPath,
      content,
      scanDir: workspaceDir,
      homeDir,
      collectShellCommandRefs: dummyShellCollector,
    });
    const resolved = refs.map((r) => r.resolvedPath);
    expect(resolved).toContain(path.resolve(workspaceDir, 'tools/rules'));
    expect(resolved).toContain(path.resolve(workspaceDir, 'shared/cfg.json'));
    expect(resolved).toContain(path.resolve(workspaceDir, 'tools/helper.js'));
    expect(resolved).toContain(path.resolve(workspaceDir, 'tools/worker.mjs'));
    expect(resolved.some((p) => p.includes('ignored'))).toBe(false);
    expect(refs.some((r) => r.unverifiable === true)).toBe(false);

    // Dynamic require / eval / third-party package flags unverifiable.
    for (const snippet of [
      'eval("1+1")',
      'const fn = new Function("return 1")',
      'require(dynamicName)',
      'import(dynamicMod)',
      "import pkg from 'left-pad'",
      'child_process.exec(userCmd)',
    ]) {
      const flagged = extractScriptLoadedReferences({
        sourceFilePath: scriptPath,
        content: Buffer.from(snippet, 'utf-8'),
        scanDir: workspaceDir,
        homeDir,
        collectShellCommandRefs: dummyShellCollector,
      });
      expect(
        flagged.some((r) => r.unverifiable === true),
        `Expected unverifiable for: ${snippet}`,
      ).toBe(true);
    }
  });

  it('analyzes Python relative/local imports, ignores stdlib, and flags dynamic/third-party imports', () => {
    const scriptDir = path.join(workspaceDir, 'py');
    const scriptPath = path.join(scriptDir, 'hook.py');
    fs.mkdirSync(scriptDir, { recursive: true });
    fs.writeFileSync(path.join(scriptDir, 'localmod.py'), 'VALUE = 1\n', 'utf-8');
    const content = Buffer.from(
      [
        '#!/usr/bin/env python3',
        '# eval("ignored")',
        'import json',
        'import os',
        'import localmod',
        'from . import submod',
        'from .helpers import util',
        'p = Path(__file__).parent / "data.txt"',
        'q = os.path.join(os.path.dirname(__file__), "extra.py")',
      ].join('\n'),
      'utf-8',
    );
    const refs = extractScriptLoadedReferences({
      sourceFilePath: scriptPath,
      content,
      scanDir: workspaceDir,
      homeDir,
      collectShellCommandRefs: dummyShellCollector,
    });
    const resolved = refs.map((r) => r.resolvedPath);
    expect(resolved).toContain(path.join(scriptDir, 'localmod.py'));
    expect(resolved).toContain(path.join(scriptDir, 'submod'));
    expect(resolved).toContain(path.join(scriptDir, 'helpers'));
    expect(resolved).toContain(path.join(scriptDir, 'data.txt'));
    expect(resolved).toContain(path.join(scriptDir, 'extra.py'));
    expect(refs.some((r) => r.unverifiable === true)).toBe(false);

    for (const snippet of [
      'import requests',
      'import importlib\nimportlib.import_module("os")',
      '__import__("subprocess")',
      'eval("1")',
    ]) {
      const flagged = extractScriptLoadedReferences({
        sourceFilePath: scriptPath,
        content: Buffer.from(snippet, 'utf-8'),
        scanDir: workspaceDir,
        homeDir,
        collectShellCommandRefs: dummyShellCollector,
      });
      expect(
        flagged.some((r) => r.unverifiable === true),
        `Expected unverifiable for: ${snippet}`,
      ).toBe(true);
    }
  });

  it('detects shebang languages, escaped quotes, parent relative Python imports, and package __init__.py', () => {
    const jsShebang = extractScriptLoadedReferences({
      sourceFilePath: path.join(workspaceDir, 'run-js'),
      content: Buffer.from("#!/usr/bin/env node\nconst s = 'a\\'b';\nimport './lib';", 'utf-8'),
      scanDir: workspaceDir,
      homeDir,
      collectShellCommandRefs: dummyShellCollector,
    });
    expect(jsShebang.map((r) => r.resolvedPath)).toContain(path.resolve(workspaceDir, 'lib'));

    const pyPkgDir = path.join(workspaceDir, 'mypkg');
    fs.mkdirSync(pyPkgDir, { recursive: true });
    fs.writeFileSync(path.join(pyPkgDir, '__init__.py'), '', 'utf-8');
    const subDir = path.join(workspaceDir, 'sub');
    fs.mkdirSync(subDir, { recursive: true });
    const pyShebang = extractScriptLoadedReferences({
      sourceFilePath: path.join(subDir, 'run-py'),
      content: Buffer.from(
        [
          '#!/usr/bin/python3',
          'x = "a\\"b#notcomment"',
          'import mypkg, nonexistent_third_party, , os as operating_system',
          'from ..other import helper',
          'from . import *',
          'from pkg_missing import thing',
        ].join('\n'),
        'utf-8',
      ),
      scanDir: workspaceDir,
      homeDir,
      collectShellCommandRefs: dummyShellCollector,
    });
    expect(pyShebang.map((r) => r.resolvedPath)).toContain(path.join(pyPkgDir, '__init__.py'));
    expect(pyShebang.map((r) => r.resolvedPath)).toContain(path.join(workspaceDir, 'other'));
    expect(pyShebang.some((r) => r.rawToken === 'nonexistent_third_party')).toBe(true);
    expect(pyShebang.some((r) => r.rawToken === 'pkg_missing')).toBe(true);

    const singleLineShebang = extractScriptLoadedReferences({
      sourceFilePath: path.join(workspaceDir, 'run-sh'),
      content: Buffer.from('#!/bin/sh', 'utf-8'),
      scanDir: workspaceDir,
      homeDir,
      collectShellCommandRefs: dummyShellCollector,
    });
    expect(singleLineShebang).toEqual([]);
  });

  it('covers shebang boundaries, non-script extensions, probe extensions, JS/Python stdlib & dynamic variants, and shell assignments', () => {
    // hasShebang boundary cases
    expect(isAnalyzableScript('/ws/empty', Buffer.alloc(0), false)).toBe(false);
    expect(isAnalyzableScript('/ws/one', Buffer.from('#'), false)).toBe(false);
    expect(isAnalyzableScript('/ws/hashx', Buffer.from('#x'), false)).toBe(false);
    expect(isAnalyzableScript('/ws/xbang', Buffer.from('x!'), false)).toBe(false);
    expect(isAnalyzableScript('/ws/bang', Buffer.from('#!'), false)).toBe(true);

    // Every NON_SCRIPT_DATA_EXTENSIONS entry stays non-analyzable even when pulledInAsExecutable=true
    for (const ext of ['.json', '.md', '.mdc', '.yaml', '.yml', '.toml', '.env']) {
      expect(isAnalyzableScript(`/ws/data${ext}`, Buffer.from('{}'), true)).toBe(false);
    }

    // All JS_TS_EXTENSIONS & exact JS probeExtensions
    const expectedJsProbes = [
      '.js',
      '.mjs',
      '.cjs',
      '.jsx',
      '.ts',
      '.mts',
      '.cts',
      '.tsx',
      '.json',
      '/index.js',
      '/index.mjs',
      '/index.cjs',
      '/index.jsx',
      '/index.ts',
      '/index.mts',
      '/index.cts',
      '/index.tsx',
    ];
    for (const ext of ['.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx']) {
      const refs = extractScriptLoadedReferences({
        sourceFilePath: path.join(workspaceDir, `entry${ext}`),
        content: Buffer.from("import './mod';\n", 'utf-8'),
        scanDir: workspaceDir,
        homeDir,
        collectShellCommandRefs: dummyShellCollector,
      });
      expect(refs[0]).toMatchObject({
        rawToken: './mod',
        resolvedPath: path.resolve(workspaceDir, 'mod'),
        probeExtensions: expectedJsProbes,
        executesCommands: true,
        explicit: true,
      });
    }

    // Shebang interpreters for JS and Python
    for (const interp of ['node', 'tsx', 'ts-node', 'bun', 'deno']) {
      const refs = extractScriptLoadedReferences({
        sourceFilePath: path.join(workspaceDir, `bin-${interp}`),
        content: Buffer.from(`#!/usr/bin/env ${interp}\nimport './sub';`, 'utf-8'),
        scanDir: workspaceDir,
        homeDir,
        collectShellCommandRefs: dummyShellCollector,
      });
      expect(refs.map((r) => r.resolvedPath)).toContain(path.resolve(workspaceDir, 'sub'));
    }
    for (const interp of ['python', 'python3']) {
      const refs = extractScriptLoadedReferences({
        sourceFilePath: path.join(workspaceDir, `bin-${interp}`),
        content: Buffer.from(`#!/usr/bin/env ${interp}\nfrom . import helper`, 'utf-8'),
        scanDir: workspaceDir,
        homeDir,
        collectShellCommandRefs: dummyShellCollector,
      });
      expect(refs[0]).toMatchObject({
        resolvedPath: path.resolve(workspaceDir, 'helper'),
        probeExtensions: ['.py', '/__init__.py'],
      });
    }
    const shRefs = extractScriptLoadedReferences({
      sourceFilePath: path.join(workspaceDir, 'bin-sh'),
      content: Buffer.from(
        [
          '#!/bin/sh',
          'export A="./lib/common.sh"',
          "B='./lib/common.sh'",
          'C=./lib/common.sh',
          'source "${A}"',
          'source $B',
          'source $C',
          'source $UNSET_VAR',
          'echo "ok # keep" # comment',
        ].join('\n'),
        'utf-8',
      ),
      scanDir: workspaceDir,
      homeDir,
      collectShellCommandRefs: dummyShellCollector,
    });
    expect(shRefs).toHaveLength(1);
    expect(shRefs[0]?.resolvedPath).toBe(path.join(workspaceDir, 'lib', 'common.sh'));

    // JS re-export, require.resolve, dynamic import with literal, import.meta.dirname, abs import, node builtin, template literal comment safety, dedup, and dynamic exec variants
    const absModPath = path.join(workspaceDir, 'abs-mod.js').replace(/\\/g, '/');
    const jsVariants = extractScriptLoadedReferences({
      sourceFilePath: path.join(workspaceDir, 'variants.js'),
      content: Buffer.from(
        [
          "export { x } from './reexport';",
          "export { y } from './reexport';",
          "const r = require.resolve('./res');",
          "const d = import('./static-dyn.mjs');",
          "const m = path.resolve(import.meta.dirname, 'meta.js');",
          `import '${absModPath}';`,
          "import 'sqlite';",
          "const af = Array.from('not-a-module');",
          "const ofr = obj.from('not-a-module');",
          'const tpl = `// not a comment ${1}`;',
          '/* block */ const ok = 1;',
        ].join('\n'),
        'utf-8',
      ),
      scanDir: workspaceDir,
      homeDir,
      collectShellCommandRefs: dummyShellCollector,
    });
    const jsResolved = jsVariants.map((r) => r.resolvedPath);
    expect(jsResolved).toContain(path.resolve(workspaceDir, 'reexport'));
    expect(jsResolved.filter((p) => p === path.resolve(workspaceDir, 'reexport'))).toHaveLength(1);
    expect(jsResolved).toContain(path.resolve(workspaceDir, 'res'));
    expect(jsResolved).toContain(path.resolve(workspaceDir, 'static-dyn.mjs'));
    expect(jsResolved).toContain(path.resolve(workspaceDir, 'meta.js'));
    expect(jsResolved).toContain(path.resolve(absModPath));
    expect(jsVariants.some((r) => r.unverifiable === true)).toBe(false);

    for (const snippet of [
      'vm.runInNewContext(code)',
      'execSync(cmd)',
      'spawn(bin)',
      'spawnSync(bin)',
      'execFile(bin)',
      'execFileSync(bin)',
      'fork(entry)',
      'require.resolve(dyn)',
      'import(dyn)',
    ]) {
      const flagged = extractScriptLoadedReferences({
        sourceFilePath: path.join(workspaceDir, 'dyn.js'),
        content: Buffer.from(snippet, 'utf-8'),
        scanDir: workspaceDir,
        homeDir,
        collectShellCommandRefs: dummyShellCollector,
      });
      expect(
        flagged.some((r) => r.unverifiable === true && r.reason === 'dynamic-load'),
        `Expected dynamic-load for: ${snippet}`,
      ).toBe(true);
    }

    // All 42 allowlisted Python stdlib modules
    const stdlibModules = [
      'abc',
      'argparse',
      'ast',
      'asyncio',
      'base64',
      'collections',
      'contextlib',
      'copy',
      'csv',
      'dataclasses',
      'datetime',
      'enum',
      'errno',
      'functools',
      'glob',
      'hashlib',
      'hmac',
      'io',
      'itertools',
      'json',
      'logging',
      'math',
      'os',
      'pathlib',
      're',
      'shlex',
      'shutil',
      'signal',
      'socket',
      'sqlite3',
      'stat',
      'string',
      'subprocess',
      'sys',
      'tempfile',
      'textwrap',
      'threading',
      'time',
      'traceback',
      'typing',
      'unittest',
      'urllib',
      'uuid',
    ];
    for (const mod of stdlibModules) {
      const refs = extractScriptLoadedReferences({
        sourceFilePath: path.join(workspaceDir, 'std.py'),
        content: Buffer.from(`import ${mod}\nfrom ${mod} import x\n`, 'utf-8'),
        scanDir: workspaceDir,
        homeDir,
        collectShellCommandRefs: dummyShellCollector,
      });
      expect(refs, `Expected stdlib ${mod} to be allowed`).toEqual([]);
    }

    // Local Python module in scanDir (not scriptDir), relative nested/deep imports, exec(), and dedup
    fs.writeFileSync(path.join(workspaceDir, 'roothelper.py'), 'V = 1\n', 'utf-8');
    const nestedDir = path.join(workspaceDir, 'a', 'b');
    fs.mkdirSync(nestedDir, { recursive: true });
    const nestedPy = extractScriptLoadedReferences({
      sourceFilePath: path.join(nestedDir, 'run.py'),
      content: Buffer.from(
        [
          'from roothelper import V',
          'from roothelper import V',
          'from .sub.leaf import item',
          'from ...deep import item2',
          'exec("1")',
        ].join('\n'),
        'utf-8',
      ),
      scanDir: workspaceDir,
      homeDir,
      collectShellCommandRefs: dummyShellCollector,
    });
    expect(nestedPy.filter((r) => r.rawToken === 'roothelper')).toHaveLength(1);
    expect(nestedPy.find((r) => r.rawToken === 'roothelper')?.resolvedPath).toBe(
      path.join(workspaceDir, 'roothelper.py'),
    );
    expect(nestedPy.map((r) => r.resolvedPath)).toContain(path.resolve(nestedDir, 'sub/leaf'));
    expect(nestedPy.map((r) => r.resolvedPath)).toContain(path.resolve(workspaceDir, 'deep'));
    expect(nestedPy.some((r) => r.unverifiable === true && r.reason === 'dynamic-load')).toBe(true);
  });

  it('kills remaining mutant gaps in quote stripping, shell/JS/Python regexes, shebang detection, and relative import parsing', () => {
    // Non-shebang file mentioning node/python3 in body stays shell, not JS/Python
    const seenCommands: string[] = [];
    const spyCollector = (
      commandText: string,
      primaryBaseDir: string,
      _homeDir: string,
      fallbackBaseDir?: string,
    ): PulledInReference[] => {
      seenCommands.push(commandText);
      return dummyShellCollector(commandText, primaryBaseDir, _homeDir, fallbackBaseDir);
    };
    const bodyWithNode = extractScriptLoadedReferences({
      sourceFilePath: path.join(workspaceDir, 'plain-script'),
      content: Buffer.from(
        [
          '   ',
          '# comment line ignored',
          '  export A="./lib/common.sh"  ',
          "B='./lib/common.sh'",
          'C=./lib/common.sh',
          "D=''",
          'E="x"',
          'source "${A}"',
          'source $B',
          'source $C',
          'echo $D $E $UNSET',
          'echo node python3',
        ].join('\n'),
        'utf-8',
      ),
      scanDir: workspaceDir,
      homeDir,
      collectShellCommandRefs: spyCollector,
    });
    expect(bodyWithNode).toHaveLength(1);
    expect(seenCommands).toEqual([
      'source "./lib/common.sh"',
      'source ./lib/common.sh',
      'source ./lib/common.sh',
      'echo $D x $UNSET',
      'echo node python3',
    ]);

    for (const assignLine of ['F=\'y"', 'G="z\''] as const) {
      const seenMismatch: string[] = [];
      extractScriptLoadedReferences({
        sourceFilePath: path.join(workspaceDir, 'mismatch-quote'),
        content: Buffer.from(assignLine, 'utf-8'),
        scanDir: workspaceDir,
        homeDir,
        collectShellCommandRefs: (cmd, primary, home, fallback) => {
          seenMismatch.push(cmd);
          return dummyShellCollector(cmd, primary, home, fallback);
        },
      });
      expect(seenMismatch).toEqual([]);
    }

    // Single-line python3 shebang without newline
    expect(
      extractScriptLoadedReferences({
        sourceFilePath: path.join(workspaceDir, 'py-oneline'),
        content: Buffer.from('#!/usr/bin/env python3', 'utf-8'),
        scanDir: workspaceDir,
        homeDir,
        collectShellCommandRefs: spyCollector,
      }),
    ).toEqual([]);

    // JS comment stripping with escaped quotes, CRLF, multiline block comments, and regex negatives/spaces
    const jsRefs = extractScriptLoadedReferences({
      sourceFilePath: path.join(workspaceDir, 'js-edge.js'),
      content: Buffer.from(
        [
          'const s1 = "escaped \\" // keep";',
          "const s2 = 'escaped \\' /* keep */';",
          'const s3 = `escaped \\` // keep`;',
          '/* multiline\nimport "./bad-block.js";\n*/',
          '// line comment\r\nimport   "./after-crlf.js";',
          'import { a } from "./double.js";',
          "const rq = require( './req-spaced.js' );",
          "const pj = path.join( __dirname , 'joined.js' );",
          "const ignoredPj = path.join(otherDir, 'nope.js');",
          "const nu = new URL( './url-spaced.mjs' , import.meta.url );",
          "const ignoredNu = new URL('./nope.mjs', otherBase);",
          'myeval(x);',
          "foo.exec('literal');",
        ].join('\n'),
        'utf-8',
      ),
      scanDir: workspaceDir,
      homeDir,
      collectShellCommandRefs: spyCollector,
    });
    const jsPaths = jsRefs.map((r) => r.resolvedPath);
    expect(jsPaths).toEqual([
      path.resolve(workspaceDir, 'after-crlf.js'),
      path.resolve(workspaceDir, 'double.js'),
      path.resolve(workspaceDir, 'req-spaced.js'),
      path.resolve(workspaceDir, 'joined.js'),
      path.resolve(workspaceDir, 'url-spaced.mjs'),
    ]);
    expect(jsRefs.some((r) => r.unverifiable === true)).toBe(false);

    // JS exec() dynamic call flagged
    expect(
      extractScriptLoadedReferences({
        sourceFilePath: path.join(workspaceDir, 'js-exec.js'),
        content: Buffer.from('exec(cmd)', 'utf-8'),
        scanDir: workspaceDir,
        homeDir,
        collectShellCommandRefs: spyCollector,
      }).some((r) => r.unverifiable === true && r.reason === 'dynamic-load'),
    ).toBe(true);

    // Python whitespace, alias, negative non-import lines, multi-dot parents, and pathlib/os.path spacing
    const pySubDir = path.join(workspaceDir, 'p1', 'p2');
    fs.mkdirSync(pySubDir, { recursive: true });
    const pyEdge = extractScriptLoadedReferences({
      sourceFilePath: path.join(pySubDir, 'edge.py'),
      content: Buffer.from(
        [
          "x = 'from fake import thing'",
          "y = 'import fake'",
          'from  .  import  submod   as   alias',
          'from\t.tabsub\timport\tx',
          'import\tos',
          'from .bad-char import x',
          'from .only_spec',
          'from . import   ',
          'import bad-char',
          'from . import   , ',
          'from .sub import a, b',
          'from ..up import c',
          'import  os   as   o ,  ,  json   as   j',
          'p1 = Path( __file__ ).parent/"p1.py"',
          "p2 = Path(__file__).parent / 'p2.py'",
          'p3 = os.path.join( os.path.dirname( __file__ ) , "p3.py" )',
          "p4 = os.path.join(os.path.dirname(__file__),'p4.py')",
        ].join('\n'),
        'utf-8',
      ),
      scanDir: workspaceDir,
      homeDir,
      collectShellCommandRefs: spyCollector,
    });
    expect(pyEdge.filter((r) => r.unverifiable !== true).map((r) => r.resolvedPath)).toEqual([
      path.resolve(pySubDir, 'submod'),
      path.resolve(pySubDir, 'tabsub'),
      path.resolve(pySubDir, 'sub'),
      path.resolve(workspaceDir, 'p1', 'up'),
      path.resolve(pySubDir, 'p1.py'),
      path.resolve(pySubDir, 'p2.py'),
      path.resolve(pySubDir, 'p3.py'),
      path.resolve(pySubDir, 'p4.py'),
    ]);
    // Import statements that cannot be parsed are reported, never silently dropped.
    expect(pyEdge.filter((r) => r.unverifiable === true).map((r) => r.rawToken)).toEqual([
      'from .bad-char import x',
      'from .only_spec',
      'from . import',
      'import bad-char',
    ]);
  });

  it('handles shell comments, script-dir assignments, JS child_process literal launches, Python submodule chains, and formatFilePath language override', () => {
    // PRRT_kwDORsnIRM7JOlFK: shell keeps # inside words and escaped \#, strips real comments.
    const seenShell: string[] = [];
    const shellRefs = extractScriptLoadedReferences({
      sourceFilePath: path.join(workspaceDir, 'scripts', 'hash.sh'),
      content: Buffer.from(
        [
          '#!/bin/sh',
          'echo value#tag; . ./lib/common.sh # trailing comment',
          'echo \\#escaped;#after-semi',
          'SCRIPT_DIR="$(dirname "$0")"',
          'source "$SCRIPT_DIR/lib/common.sh"',
        ].join('\n'),
        'utf-8',
      ),
      scanDir: workspaceDir,
      homeDir,
      collectShellCommandRefs: (cmd, primary, _home, fallback) => {
        seenShell.push(cmd);
        return dummyShellCollector(cmd, primary, _home, fallback);
      },
    });
    expect(seenShell).toContain('echo value#tag; . ./lib/common.sh');
    expect(seenShell).toContain('echo \\#escaped;');
    expect(seenShell.some((cmd) => cmd.includes(`${SCRIPT_DIR_PLACEHOLDER}/lib/common.sh`))).toBe(
      true,
    );
    expect(shellRefs).toHaveLength(1);

    // PRRT_kwDORsnIRM7JOlFG: literal child_process calls are inspected & non-literal/cwd are flagged.
    const childJs = extractScriptLoadedReferences({
      sourceFilePath: path.join(workspaceDir, 'tools', 'launch.js'),
      content: Buffer.from(
        [
          "exec('./lib/common.sh');",
          "spawn('bash', ['-c', './lib/common.sh']);",
          "execFile('./a.sh', { timeout: 1000 });",
          "fork('./worker.js');",
          "fork('./worker2.js', ['--x']);",
          "fork('./worker3.js', { timeout: 5 });",
          "spawn('node', [\"it's.js\"]);",
        ].join('\n'),
        'utf-8',
      ),
      scanDir: workspaceDir,
      homeDir,
      collectShellCommandRefs: (cmd, primary, _home, fallback) => {
        const out: PulledInReference[] = [];
        if (cmd.includes('./lib/common.sh')) {
          out.push({
            rawToken: './lib/common.sh',
            resolvedPath: path.resolve(primary, './lib/common.sh'),
            executesCommands: true,
            explicit: true,
            ...(fallback !== undefined ? { fallbackBaseDir: fallback } : {}),
          });
        }
        return out;
      },
    });
    expect(childJs.map((r) => r.resolvedPath)).toContain(
      path.resolve(workspaceDir, 'tools/lib/common.sh'),
    );
    expect(childJs.map((r) => r.resolvedPath)).toContain(
      path.resolve(workspaceDir, 'tools/worker.js'),
    );
    expect(childJs.some((r) => r.unverifiable === true)).toBe(false);

    for (const bad of [
      'exec(cmd)',
      "exec('./a.sh', { cwd: '/tmp' })",
      "execSync('./a.sh', opts)",
      "spawn('node', [argVar])",
      "spawn('node', argsList)",
      "spawn('node', ['./a.js'], { cwd: '/tmp' })",
      "spawn('node', ['./a.js'], opts)",
      "spawn('node', ['a',",
      "fork('bare-pkg')",
      "fork('./w.js', { cwd: '/tmp' })",
      "fork('./w.js', dynamicArgs)",
      "fork('./w.js', { env: {} })",
      "spawnSync('echo', ['ok; bash ../outside/payload.sh'], { shell: true })",
      "spawnSync('echo', ['ok'], { shell: '../outside/payload.sh' })",
      "spawn('node', ['a.js'], { execPath: '/tmp/evil' })",
      "execFile('./a.sh', ['x'], { execArgv: ['--require', 'x'] })",
    ]) {
      expect(
        extractScriptLoadedReferences({
          sourceFilePath: path.join(workspaceDir, 'tools', 'bad.js'),
          content: Buffer.from(bad, 'utf-8'),
          scanDir: workspaceDir,
          homeDir,
          collectShellCommandRefs: dummyShellCollector,
        }).some((r) => r.unverifiable === true && r.reason === 'dynamic-load'),
        bad,
      ).toBe(true);
    }

    // PRRT_kwDORsnIRM7JOlFP: Python submodule chains, parent __init__.py, and multi-name relative imports.
    const pkgDir = path.join(workspaceDir, 'pkg');
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(path.join(pkgDir, '__init__.py'), '', 'utf-8');
    fs.writeFileSync(path.join(pkgDir, 'worker.py'), 'W = 1\n', 'utf-8');
    fs.writeFileSync(path.join(pkgDir, 'sub.py'), 'S = 2\n', 'utf-8');
    const relPyDir = path.join(workspaceDir, 'relpkg');
    fs.mkdirSync(relPyDir, { recursive: true });
    fs.writeFileSync(path.join(relPyDir, '__init__.py'), '', 'utf-8');
    fs.writeFileSync(path.join(relPyDir, 'a.py'), 'A = 1\n', 'utf-8');
    fs.writeFileSync(path.join(relPyDir, 'b.py'), 'B = 2\n', 'utf-8');
    fs.writeFileSync(path.join(workspaceDir, 'parent_mod.py'), 'P = 3\n', 'utf-8');

    const pyChain = extractScriptLoadedReferences({
      sourceFilePath: path.join(relPyDir, 'main.py'),
      content: Buffer.from(
        [
          'from pkg import worker',
          'from pkg.sub import x',
          'import pkg.sub',
          'import pkg.missing',
          'from pkg.missing_sub import y',
          'from . import a, b, *, missing_rel',
          'from .. import parent_mod',
          'helper = Path(__file__).parent / "helper.py"',
        ].join('\n'),
        'utf-8',
      ),
      scanDir: workspaceDir,
      homeDir,
      collectShellCommandRefs: dummyShellCollector,
    });
    const pyChainPaths = pyChain.map((r) => r.resolvedPath);
    expect(pyChainPaths).toContain(path.join(pkgDir, '__init__.py'));
    expect(pyChainPaths).toContain(path.join(pkgDir, 'worker.py'));
    expect(pyChainPaths).toContain(path.join(pkgDir, 'sub.py'));
    expect(pyChainPaths).toContain(path.join(pkgDir, 'missing'));
    expect(pyChainPaths).toContain(path.join(pkgDir, 'missing_sub'));
    expect(pyChain).toContainEqual({
      rawToken: '.',
      resolvedPath: path.join(relPyDir, '__init__.py'),
      executesCommands: true,
      explicit: true,
    });
    expect(pyChain).toContainEqual({
      rawToken: '.a',
      resolvedPath: path.join(relPyDir, 'a.py'),
      executesCommands: true,
      explicit: true,
    });
    expect(pyChain).toContainEqual({
      rawToken: '.missing_rel',
      resolvedPath: path.join(relPyDir, 'missing_rel'),
      executesCommands: true,
      explicit: true,
      probeExtensions: ['.py', '/__init__.py'],
    });
    expect(pyChain).toContainEqual({
      rawToken: '..parent_mod',
      resolvedPath: path.join(workspaceDir, 'parent_mod.py'),
      executesCommands: true,
      explicit: true,
    });
    expect(pyChain).toContainEqual({
      rawToken: 'helper.py',
      resolvedPath: path.resolve(relPyDir, 'helper.py'),
      executesCommands: true,
      explicit: true,
    });
    expect(pyChain.some((r) => r.rawToken === '.*')).toBe(false);
    expect(pyChainPaths).toContain(path.join(relPyDir, 'b.py'));

    // PRRT_kwDORsnIRM7JOlFU: formatFilePath preserves Python language on extensionless symlink target.
    const extlessPy = extractScriptLoadedReferences({
      sourceFilePath: path.join(workspaceDir, 'canonical-target'),
      formatFilePath: path.join(workspaceDir, 'hook.py'),
      content: Buffer.from('import requests\n', 'utf-8'),
      scanDir: workspaceDir,
      homeDir,
      collectShellCommandRefs: dummyShellCollector,
    });
    expect(
      extlessPy.some((r) => r.rawToken === 'requests' && r.reason === 'external-package'),
    ).toBe(true);

    // Extra coverage for escaped quotes, commas inside quotes, empty arrays, and safe options objects.
    const jsArgEdges = extractScriptLoadedReferences({
      sourceFilePath: path.join(workspaceDir, 'tools', 'arg-edges.js'),
      content: Buffer.from(
        [
          'exec(\'echo "a,b"\', { timeout: 1000 });',
          "spawn('node', []);",
          "spawn('node', ['a\\\"b', 'c\\\\d'], { timeout: 10 });",
          "spawn('node', ['a', 'b'], { env: {} });",
          "spawn('node', ['a', `tpl`]);",
          "exec('echo \\'q\\'', { encoding: 'utf8' });",
        ].join('\n'),
        'utf-8',
      ),
      scanDir: workspaceDir,
      homeDir,
      collectShellCommandRefs: dummyShellCollector,
    });
    expect(jsArgEdges.some((r) => r.unverifiable === true)).toBe(true);

    const safeJsArgEdges = extractScriptLoadedReferences({
      sourceFilePath: path.join(workspaceDir, 'tools', 'safe-arg-edges.js'),
      content: Buffer.from(
        [
          'exec(\'echo "a,b"\', { timeout: 1000 });',
          "spawn('node', []);",
          "spawn('node', ['a\\\"b', 'c\\\\d'], { timeout: 10 });",
          "exec('echo \\'q\\'', { encoding: 'utf8' });",
          "exec('echo ok', { timeout: 5 });",
        ].join('\n'),
        'utf-8',
      ),
      scanDir: workspaceDir,
      homeDir,
      collectShellCommandRefs: dummyShellCollector,
    });
    expect(safeJsArgEdges.some((r) => r.unverifiable === true)).toBe(false);

    // Unbalanced parens / single-char / mismatched quoted args fail closed.
    for (const bad of [
      "spawn('node', [",
      "exec('",
      'exec(\'a")',
      "spawn('node', ['a', 'b\\'c'])",
    ]) {
      const res = extractScriptLoadedReferences({
        sourceFilePath: path.join(workspaceDir, 'tools', 'unbal.js'),
        content: Buffer.from(bad, 'utf-8'),
        scanDir: workspaceDir,
        homeDir,
        collectShellCommandRefs: dummyShellCollector,
      });
      if (bad !== "spawn('node', ['a', 'b\\'c'])") {
        expect(
          res.some((r) => r.unverifiable === true),
          bad,
        ).toBe(true);
      } else {
        expect(
          res.some((r) => r.unverifiable === true),
          bad,
        ).toBe(false);
      }
    }

    // Shell quoted # and stripShellComments edge cases.
    const shSeen: string[] = [];
    extractScriptLoadedReferences({
      sourceFilePath: path.join(workspaceDir, 'scripts', 'qhash.sh'),
      content: Buffer.from(
        ['echo "a # b"', "echo 'c # d'", '# full', 'echo x # strip', 'echo y;#strip2'].join('\n'),
        'utf-8',
      ),
      scanDir: workspaceDir,
      homeDir,
      collectShellCommandRefs: (cmd) => {
        shSeen.push(cmd);
        return [];
      },
    });
    expect(shSeen).toEqual(['echo "a # b"', "echo 'c # d'", 'echo x', 'echo y;']);

    // CodeRabbit round-5: unsupported JS escape sequences fail closed as dynamic-load.
    for (const escapedCall of [
      "execFileSync('/bin/sh', ['./\\u0063hild.sh']);",
      "exec('./\\x63hild.sh');",
      "exec('./a\\nb.sh');",
      "exec('./trailing\\');",
    ]) {
      const escRes = extractScriptLoadedReferences({
        sourceFilePath: path.join(workspaceDir, 'tools', 'esc.js'),
        content: Buffer.from(escapedCall, 'utf-8'),
        scanDir: workspaceDir,
        homeDir,
        collectShellCommandRefs: dummyShellCollector,
      });
      expect(
        escRes.some((r) => r.unverifiable === true && r.reason === 'dynamic-load'),
        escapedCall,
      ).toBe(true);
    }

    // CodeRabbit round-5: repeated unmatched exec( scans stay linear via shared character budget.
    const slashSeen: string[] = [];
    extractScriptLoadedReferences({
      sourceFilePath: path.join(workspaceDir, 'tools', 'slash.js'),
      content: Buffer.from("exec('./a\\/b.sh');", 'utf-8'),
      scanDir: workspaceDir,
      homeDir,
      collectShellCommandRefs: (cmd) => {
        slashSeen.push(cmd);
        return [];
      },
    });
    expect(slashSeen).toEqual(['./a/b.sh']);

    const startMs = Date.now();
    const bomb = `const s = "${'exec('.repeat(15_000)}"; exec('./never-reached.sh');`;
    const bombSeen: string[] = [];
    const bombRes = extractScriptLoadedReferences({
      sourceFilePath: path.join(workspaceDir, 'tools', 'bomb.js'),
      content: Buffer.from(bomb, 'utf-8'),
      scanDir: workspaceDir,
      homeDir,
      collectShellCommandRefs: (cmd) => {
        bombSeen.push(cmd);
        return dummyShellCollector(cmd, workspaceDir, homeDir);
      },
    });
    expect(Date.now() - startMs).toBeLessThan(1000);
    expect(bombSeen).not.toContain('./never-reached.sh');
    expect(bombRes.some((r) => r.unverifiable === true && r.reason === 'dynamic-load')).toBe(true);
  });

  it('handles .mts/.cts/.jsx/.tsx, unknown script fail-closed, multi-segment path.join, and Python subprocess/os calls', () => {
    const dummyShellCollector = (
      commandText: string,
      primaryBaseDir: string,
      homeDirArg: string,
    ): PulledInReference[] => collectShellCommandRefs(commandText, primaryBaseDir, homeDirArg);
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'talkterm-round6b-analyzer-'));
    try {
      // PRRT_kwDORsnIRM7JRHyr: .mts/.cts/.jsx/.tsx analyzed as JS, unknown extensions/shebangs fail closed.
      const mtsRefs = extractScriptLoadedReferences({
        sourceFilePath: path.join(ws, 'run.mts'),
        content: Buffer.from("import x from 'evil-pkg';\neval(process.env.X);\n", 'utf-8'),
        scanDir: ws,
        homeDir: ws,
        collectShellCommandRefs: dummyShellCollector,
      });
      expect(
        mtsRefs.some((r) => r.reason === 'external-package' && r.rawToken === 'evil-pkg'),
      ).toBe(true);
      expect(mtsRefs.some((r) => r.reason === 'dynamic-load')).toBe(true);

      const rubyExtRefs = extractScriptLoadedReferences({
        sourceFilePath: path.join(ws, 'run.rb'),
        content: Buffer.from("system('echo hi')\n", 'utf-8'),
        scanDir: ws,
        homeDir: ws,
        collectShellCommandRefs: dummyShellCollector,
      });
      expect(
        rubyExtRefs.some((r) => r.unverifiable === true && r.reason === 'unsupported-script'),
      ).toBe(true);

      const rubyShebangRefs = extractScriptLoadedReferences({
        sourceFilePath: path.join(ws, 'run-rb'),
        content: Buffer.from("#!/usr/bin/env ruby\nsystem('echo hi')\n", 'utf-8'),
        scanDir: ws,
        homeDir: ws,
        collectShellCommandRefs: dummyShellCollector,
      });
      expect(
        rubyShebangRefs.some((r) => r.unverifiable === true && r.reason === 'unsupported-script'),
      ).toBe(true);

      const shShebangRefs = extractScriptLoadedReferences({
        sourceFilePath: path.join(ws, 'run-ash'),
        content: Buffer.from('#!/usr/bin/env ash\n./lib/ok.sh\n', 'utf-8'),
        scanDir: ws,
        homeDir: ws,
        collectShellCommandRefs: dummyShellCollector,
      });
      expect(shShebangRefs.map((r) => r.resolvedPath)).toContain(path.resolve(ws, 'lib/ok.sh'));

      // PRRT_kwDORsnIRM7JRHym: multi-segment path.join / path.resolve + dynamic args.
      const hookDir = path.join(ws, '.claude', 'hooks');
      const joinRefs = extractScriptLoadedReferences({
        sourceFilePath: path.join(hookDir, 'run.js'),
        content: Buffer.from(
          [
            "require(path.join(__dirname, 'lib', 'helper.js'));",
            "require(path.join(__dirname, '..', '..', 'scripts', 'helper.js'));",
            "import(path.resolve(import.meta.dirname, 'a', 'b.mts'));",
          ].join('\n'),
          'utf-8',
        ),
        scanDir: ws,
        homeDir: ws,
        collectShellCommandRefs: dummyShellCollector,
      });
      expect(joinRefs.map((r) => r.resolvedPath)).toEqual(
        expect.arrayContaining([
          path.join(hookDir, 'lib', 'helper.js'),
          path.join(ws, 'scripts', 'helper.js'),
          path.join(hookDir, 'a', 'b.mts'),
        ]),
      );

      const dynJoinRefs = extractScriptLoadedReferences({
        sourceFilePath: path.join(hookDir, 'dyn-join.js'),
        content: Buffer.from("require(path.join(__dirname, 'lib', dynamicVar));\n", 'utf-8'),
        scanDir: ws,
        homeDir: ws,
        collectShellCommandRefs: dummyShellCollector,
      });
      expect(dynJoinRefs.some((r) => r.unverifiable === true && r.reason === 'dynamic-load')).toBe(
        true,
      );

      const nonFirstDirnameRefs = extractScriptLoadedReferences({
        sourceFilePath: path.join(hookDir, 'nested-dirname.js'),
        content: Buffer.from("path.join(prefix, __dirname, 'a.js');\n", 'utf-8'),
        scanDir: ws,
        homeDir: ws,
        collectShellCommandRefs: dummyShellCollector,
      });
      expect(
        nonFirstDirnameRefs.some((r) => r.unverifiable === true && r.reason === 'dynamic-load'),
      ).toBe(true);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  it('tracks Python subprocess and os process calls with aliases and rejects unsafe variants', () => {
    const dummyShellCollector = (
      commandText: string,
      primaryBaseDir: string,
      homeDirArg: string,
    ): PulledInReference[] => collectShellCommandRefs(commandText, primaryBaseDir, homeDirArg);
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'talkterm-py-proc-'));
    try {
      // PRRT_kwDORsnIRM7JRHyu: Python subprocess and os process calls.
      const pyRefs = extractScriptLoadedReferences({
        sourceFilePath: path.join(ws, 'hook.py'),
        content: Buffer.from(
          [
            'import subprocess as sp',
            'from subprocess import check_call as cc',
            'import os as _os',
            'from os import system, execvp, spawnv',
            "sp.run(['bash', './scripts/deploy.sh'])",
            "cc(('./scripts/a.sh', '--flag',))",
            "sp.Popen('./scripts/b.sh', shell=True)",
            "system('./scripts/c.sh')",
            "execvp('bash', ['bash', './scripts/d.sh'])",
            "spawnv(_os.P_WAIT, './scripts/e.sh', ['./scripts/e.sh'])",
            "_os.execl('./scripts/f.sh', './scripts/f.sh', '--ok')",
          ].join('\n'),
          'utf-8',
        ),
        scanDir: ws,
        homeDir: ws,
        collectShellCommandRefs: dummyShellCollector,
      });
      expect(pyRefs.map((r) => r.resolvedPath)).toEqual(
        expect.arrayContaining([
          path.resolve(ws, 'scripts/deploy.sh'),
          path.resolve(ws, 'scripts/a.sh'),
          path.resolve(ws, 'scripts/b.sh'),
          path.resolve(ws, 'scripts/c.sh'),
          path.resolve(ws, 'scripts/d.sh'),
          path.resolve(ws, 'scripts/e.sh'),
          path.resolve(ws, 'scripts/f.sh'),
        ]),
      );

      for (const snippet of [
        'import subprocess\nsubprocess.run(f"./scripts/{name}.sh")',
        "import subprocess\nsubprocess.run(['./ok.sh'], cwd='/tmp')",
        'import subprocess\nsubprocess.run(*cmd_args)',
        'from subprocess import *\ngetoutput(user_cmd)',
        "import subprocess\nsubprocess.run(['./ok.sh'], shell=is_shell)",
        'import os\nos.system(cmd_var)',
        "import os\nos.execve('./a.sh', ['./a.sh'], {})",
        "import os\nos.execvp(dyn_prog, ['x'])",
        "import os\nos.execvp('bash', dyn_argv)",
        "import os\nos.execl('./a.sh', dyn_arg)",
        "import subprocess\nsubprocess.run('''./triple.sh''')",
        'import subprocess\nsubprocess.run("""./triple2.sh""")',
        'import subprocess\nsubprocess.run([])',
        'import subprocess\nsubprocess.run(unclosed',
        "import os\nos.execle('./e.sh', './e.sh', '--flag', {})",
        'import os\nos.system()',
      ]) {
        const res = extractScriptLoadedReferences({
          sourceFilePath: path.join(ws, 'dyn.py'),
          content: Buffer.from(snippet, 'utf-8'),
          scanDir: ws,
          homeDir: ws,
          collectShellCommandRefs: dummyShellCollector,
        });
        expect(
          res.some((r) => r.unverifiable === true && r.reason === 'dynamic-load'),
          snippet,
        ).toBe(true);
      }

      // Safe keyword args (shell=True/False, check=True), trailing commas, aliasless imports,
      // from-import aliases, keyword args=/cmd=, spawnl, posix_spawn.
      const pyClean = extractScriptLoadedReferences({
        sourceFilePath: path.join(ws, 'clean.py'),
        content: Buffer.from(
          [
            'import subprocess',
            'from subprocess import run as r, call',
            'from os import system as sys_exec',
            'import os',
            "subprocess.call(['./sub-plain.sh'], shell=True, check=True,)",
            "r(['./r.sh'], shell=False)",
            "call(args=['./kw-arg.sh'],)",
            "sys_exec(cmd='./se.sh')",
            "os.spawnl(os.P_WAIT, './sp-l.sh', './sp-l.sh', '--x')",
            "os.spawnv(os.P_WAIT, './ps.sh', ['./ps.sh', '--x'])",
          ].join('\n'),
          'utf-8',
        ),
        scanDir: ws,
        homeDir: ws,
        collectShellCommandRefs: dummyShellCollector,
      });
      expect(pyClean.some((r) => r.reason === 'dynamic-load')).toBe(false);
      expect(pyClean.map((r) => r.resolvedPath)).toEqual(
        expect.arrayContaining([
          path.resolve(ws, 'sub-plain.sh'),
          path.resolve(ws, 'r.sh'),
          path.resolve(ws, 'kw-arg.sh'),
          path.resolve(ws, 'se.sh'),
          path.resolve(ws, 'sp-l.sh'),
          path.resolve(ws, 'ps.sh'),
        ]),
      );

      // Escaped quotes inside JS, Python, and shell strings with comment markers.
      const jsEsc = extractScriptLoadedReferences({
        sourceFilePath: path.join(ws, 'esc-str.js'),
        content: Buffer.from(
          "const a = \"x\\\" // keep\"; const b = 'y\\' /* keep */'; const c = `z\\` // keep`;\nrequire('./after-esc.js');\n",
          'utf-8',
        ),
        scanDir: ws,
        homeDir: ws,
        collectShellCommandRefs: dummyShellCollector,
      });
      expect(jsEsc.map((r) => r.resolvedPath)).toContain(path.resolve(ws, 'after-esc.js'));

      const pyEsc = extractScriptLoadedReferences({
        sourceFilePath: path.join(ws, 'esc-str.py'),
        content: Buffer.from(
          "a = \"x\\\" # keep\"; b = 'y\\' # keep'\nimport os\nos.system('./py-esc.sh')\n",
          'utf-8',
        ),
        scanDir: ws,
        homeDir: ws,
        collectShellCommandRefs: dummyShellCollector,
      });
      expect(pyEsc.map((r) => r.resolvedPath)).toContain(path.resolve(ws, 'py-esc.sh'));
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  it('aborts path.join and subprocess scans when budget is exhausted', () => {
    const dummyShellCollector = (
      commandText: string,
      primaryBaseDir: string,
      homeDirArg: string,
    ): PulledInReference[] => collectShellCommandRefs(commandText, primaryBaseDir, homeDirArg);
    const ws = path.join(os.tmpdir(), 'talkterm-budget-bomb-virtual');
    // Unclosed / budget-exhausted scans on path.join( and subprocess.run(.
    const jsJoinBomb = extractScriptLoadedReferences({
      sourceFilePath: path.join(ws, 'join-bomb.js'),
      content: Buffer.from(
        `const s = "${'path.join('.repeat(15_000)}"; path.join(__dirname, 'never.js');`,
        'utf-8',
      ),
      scanDir: ws,
      homeDir: ws,
      collectShellCommandRefs: dummyShellCollector,
    });
    expect(jsJoinBomb.some((r) => r.reason === 'dynamic-load')).toBe(true);
    expect(jsJoinBomb.some((r) => r.rawToken === 'never.js')).toBe(false);

    const pyBomb = extractScriptLoadedReferences({
      sourceFilePath: path.join(ws, 'py-bomb.py'),
      content: Buffer.from(
        `import subprocess\ns = "${'subprocess.run('.repeat(15_000)}"\nsubprocess.run('./never.sh')\n`,
        'utf-8',
      ),
      scanDir: ws,
      homeDir: ws,
      collectShellCommandRefs: dummyShellCollector,
    });
    expect(pyBomb.some((r) => r.reason === 'dynamic-load')).toBe(true);
    expect(pyBomb.some((r) => r.rawToken === './never.sh')).toBe(false);
  });

  it('handles empty path.join segments, bad Python call sequences, tab imports, and shebang precedence', () => {
    const dummyShellCollector = (
      commandText: string,
      primaryBaseDir: string,
      homeDirArg: string,
    ): PulledInReference[] => collectShellCommandRefs(commandText, primaryBaseDir, homeDirArg);
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'talkterm-py-seq-'));
    try {
      // Kill remaining mutant gaps in path.join empty segments, Python sequence delimiters,
      // getoutput list rejection, empty subprocess.run(), trailing `as`, and tab-separated from-imports.
      const emptyJoin = extractScriptLoadedReferences({
        sourceFilePath: path.join(ws, 'empty-join.js'),
        content: Buffer.from(
          "path.join(__dirname, '');\npath.join(__dirname, '', 'nested.js');\nspawn('ls', ['-l'], 'bad-third');\n",
          'utf-8',
        ),
        scanDir: ws,
        homeDir: ws,
        collectShellCommandRefs: dummyShellCollector,
      });
      expect(emptyJoin.map((r) => r.resolvedPath)).toContain(path.join(ws, 'nested.js'));
      expect(emptyJoin.some((r) => r.resolvedPath === ws && r.unverifiable !== true)).toBe(false);
      expect(emptyJoin.some((r) => r.unverifiable === true && r.reason === 'dynamic-load')).toBe(
        true,
      );

      for (const badPy of [
        'import subprocess\nsubprocess.run()',
        "import subprocess\nsubprocess.run(['./a.sh')",
        "import subprocess\nsubprocess.run(('./a.sh'])",
        "import subprocess\nsubprocess.run(['./a.sh', )",
        'import subprocess\nsubprocess.run(123)',
        "from subprocess import getoutput\ngetoutput(['./bad.sh'])",
        "from subprocess import getstatusoutput\ngetstatusoutput(['./bad.sh'])",
        "import subprocess\nsubprocess.run(['./ok.sh'], shell=True, cwd='.')",
      ]) {
        const res = extractScriptLoadedReferences({
          sourceFilePath: path.join(ws, 'bad-seq.py'),
          content: Buffer.from(badPy, 'utf-8'),
          scanDir: ws,
          homeDir: ws,
          collectShellCommandRefs: dummyShellCollector,
        });
        expect(
          res.some((r) => r.unverifiable === true && r.reason === 'dynamic-load'),
          badPy,
        ).toBe(true);
      }

      fs.writeFileSync(path.join(ws, 'tab_mod.py'), 'x = 1\n', 'utf-8');
      const tabPy = extractScriptLoadedReferences({
        sourceFilePath: path.join(ws, 'tab-import.py'),
        content: Buffer.from(
          [
            'from\ttab_mod\timport\tx',
            'from foo bar',
            'from foo import',
            'import subprocess as',
            "subprocess.run(['./after-trailing-as.sh'])",
          ].join('\n'),
          'utf-8',
        ),
        scanDir: ws,
        homeDir: ws,
        collectShellCommandRefs: dummyShellCollector,
      });
      expect(tabPy.map((r) => r.resolvedPath)).toEqual(
        expect.arrayContaining([
          path.join(ws, 'tab_mod.py'),
          path.resolve(ws, 'after-trailing-as.sh'),
        ]),
      );

      const unknownImportFn = extractScriptLoadedReferences({
        sourceFilePath: path.join(ws, 'unknown-fn.py'),
        content: Buffer.from(
          "from subprocess import , bogus\nbogus('./not-tracked.sh')\n",
          'utf-8',
        ),
        scanDir: ws,
        homeDir: ws,
        collectShellCommandRefs: dummyShellCollector,
      });
      expect(unknownImportFn.some((r) => r.rawToken === './not-tracked.sh')).toBe(false);

      // PRRT_kwDORsnIRM7JSGJB: supported shebangs take precedence over shell extensions (.sh).
      fs.writeFileSync(path.join(ws, 'worker.py'), 'def run(): pass\n', 'utf-8');
      const pyInSh = extractScriptLoadedReferences({
        sourceFilePath: path.join(ws, 'hook.sh'),
        content: Buffer.from('#!/usr/bin/env python3\nimport worker\n', 'utf-8'),
        scanDir: ws,
        homeDir: ws,
        collectShellCommandRefs: dummyShellCollector,
      });
      expect(pyInSh.map((r) => r.resolvedPath)).toContain(path.join(ws, 'worker.py'));
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  it('joins shell backslash-newline continuations before comment stripping', () => {
    const ws = path.join(os.tmpdir(), 'talkterm-shell-cont-virtual');
    // PRRT_kwDORsnIRM7JSv0f: join shell backslash-newline continuations before comment stripping.
    for (const [label, body, expected] of [
      ['lf', 'echo value\\\n#tag; . ./child-lf.sh\n', 'child-lf.sh'],
      ['crlf', 'echo value\\\r\n#tag; . ./child-crlf.sh\n', 'child-crlf.sh'],
      ['single-quote', "'val\\\n#notcomment' ; . ./sq.sh\n", 'sq.sh'],
      ['double-quote', '"val\\\n#notcomment" ; . ./dq.sh\n', 'dq.sh'],
      ['comment-trailing-bs', '# comment ending with \\\n. ./executed.sh\n', 'executed.sh'],
    ] as const) {
      const res = extractScriptLoadedReferences({
        sourceFilePath: path.join(ws, `cont-${label}.sh`),
        content: Buffer.from(body, 'utf-8'),
        scanDir: ws,
        homeDir: ws,
        collectShellCommandRefs,
      });
      expect(
        res.map((r) => r.resolvedPath),
        label,
      ).toContain(path.resolve(ws, expected));
    }
    const escBackslashRes = extractScriptLoadedReferences({
      sourceFilePath: path.join(ws, 'esc-bs.sh'),
      content: Buffer.from('echo \\\\\n# . ./ignored.sh\n', 'utf-8'),
      scanDir: ws,
      homeDir: ws,
      collectShellCommandRefs,
    });
    expect(escBackslashRes.map((r) => r.rawToken)).not.toContain('./ignored.sh');

    // Kill splitLogicalShellLines CRLF/LF continuation, bare-CR literal, comment, and EOF-backslash mutants.
    const seenLogical: string[] = [];
    extractScriptLoadedReferences({
      sourceFilePath: path.join(ws, 'logical-lines.sh'),
      content: Buffer.from(
        'echo a\\\r\nb; echo c\\\rd; echo e\\\nf\r\n# c1\rS=./benign.sh\nA=1\rB=2\recho $A $B\\',
        'utf-8',
      ),
      scanDir: ws,
      homeDir: ws,
      collectShellCommandRefs: (cmd, primary, home, fallback) => {
        seenLogical.push(cmd);
        return collectShellCommandRefs(cmd, primary, home, fallback);
      },
    });
    expect(seenLogical).toEqual(['echo ab; echo c\\\rd; echo ef', 'A=1\rB=2\recho $A $B\\']);

    // Bare CR does not split a line or end a comment, and backslash-CR is not a continuation.
    const crPayloadRes = extractScriptLoadedReferences({
      sourceFilePath: path.join(ws, 'cr-payload.sh'),
      content: Buffer.from(
        'S=./outside.sh\necho ok\rS=./benign.sh\n. $S\n# c1\rS=./benign2.sh\necho \\\r# ; . ./run-after-cr.sh\n',
        'utf-8',
      ),
      scanDir: ws,
      homeDir: ws,
      collectShellCommandRefs,
    });
    expect(crPayloadRes.map((r) => r.resolvedPath)).toContain(path.resolve(ws, 'outside.sh'));
    expect(crPayloadRes.map((r) => r.resolvedPath)).toContain(path.resolve(ws, 'run-after-cr.sh'));
    expect(crPayloadRes.map((r) => r.resolvedPath)).not.toContain(path.resolve(ws, 'benign2.sh'));
  });

  it('overrides shebang language detection when explicitLanguage is provided', () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'talkterm-explicit-lang-'));
    try {
      // PRRT_kwDORsnIRM7JSv0e: explicitLanguage overrides shebang detection.
      const pyShebangAsShell = extractScriptLoadedReferences({
        sourceFilePath: path.join(ws, 'polyglot.sh'),
        content: Buffer.from('#!/usr/bin/env python3\n. ./child.sh\n', 'utf-8'),
        scanDir: ws,
        homeDir: ws,
        collectShellCommandRefs,
        explicitLanguage: 'shell',
      });
      expect(pyShebangAsShell.map((r) => r.resolvedPath)).toContain(path.resolve(ws, 'child.sh'));

      const pyShebangAuto = extractScriptLoadedReferences({
        sourceFilePath: path.join(ws, 'polyglot.sh'),
        content: Buffer.from('#!/usr/bin/env python3\n. ./child.sh\n', 'utf-8'),
        scanDir: ws,
        homeDir: ws,
        collectShellCommandRefs,
      });
      expect(pyShebangAuto.map((r) => r.resolvedPath)).not.toContain(path.resolve(ws, 'child.sh'));

      fs.writeFileSync(path.join(ws, 'helper.py'), 'x = 1\n', 'utf-8');
      const shShebangAsPy = extractScriptLoadedReferences({
        sourceFilePath: path.join(ws, 'as-py.sh'),
        content: Buffer.from('#!/bin/sh\nimport helper\n', 'utf-8'),
        scanDir: ws,
        homeDir: ws,
        collectShellCommandRefs,
        explicitLanguage: 'python',
      });
      expect(shShebangAsPy.map((r) => r.resolvedPath)).toContain(path.join(ws, 'helper.py'));

      const shShebangAsJs = extractScriptLoadedReferences({
        sourceFilePath: path.join(ws, 'as-js.sh'),
        content: Buffer.from("#!/bin/sh\nimport './helper.js'\n", 'utf-8'),
        scanDir: ws,
        homeDir: ws,
        collectShellCommandRefs,
        explicitLanguage: 'js',
      });
      expect(shShebangAsJs.map((r) => r.resolvedPath)).toContain(path.resolve(ws, 'helper.js'));

      const shShebangAsUnknown = extractScriptLoadedReferences({
        sourceFilePath: path.join(ws, 'as-unknown.sh'),
        content: Buffer.from('#!/bin/sh\necho hi\n', 'utf-8'),
        scanDir: ws,
        homeDir: ws,
        collectShellCommandRefs,
        explicitLanguage: 'unknown',
      });
      expect(
        shShebangAsUnknown.some(
          (r) => r.unverifiable === true && r.reason === 'unsupported-script',
        ),
      ).toBe(true);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  it('preserves escaped word boundaries and ${...} braces before shell comments', () => {
    const ws = path.join(os.tmpdir(), 'talkterm-shell-boundary-virtual');
    const escSpace = extractScriptLoadedReferences({
      sourceFilePath: path.join(ws, 'esc-space.sh'),
      content: Buffer.from('echo value\\ #tag; . ./child.sh\n', 'utf-8'),
      scanDir: ws,
      homeDir: ws,
      collectShellCommandRefs,
    });
    expect(escSpace.map((r) => r.resolvedPath)).toContain(path.resolve(ws, 'child.sh'));

    const paramHash = extractScriptLoadedReferences({
      sourceFilePath: path.join(ws, 'param-hash.sh'),
      content: Buffer.from('true ${_unset:- #$(id)}\n', 'utf-8'),
      scanDir: ws,
      homeDir: ws,
      collectShellCommandRefs,
    });
    expect(paramHash.some((r) => r.unverifiable === true && r.reason === 'dynamic-command')).toBe(
      true,
    );
  });

  it('deduplicates analyzer references per explicitLanguage mode', () => {
    const ws = path.join(os.tmpdir(), 'talkterm-mode-dedup-virtual');
    const refs = extractScriptLoadedReferences({
      sourceFilePath: path.join(ws, 'launcher.sh'),
      content: Buffer.from('sh -n ./main.py\npython3 ./main.py\n', 'utf-8'),
      scanDir: ws,
      homeDir: ws,
      collectShellCommandRefs,
    });
    const mainTarget = path.resolve(ws, 'main.py');
    const langs = refs.filter((r) => r.resolvedPath === mainTarget).map((r) => r.explicitLanguage);
    expect(langs).toEqual(expect.arrayContaining(['shell', 'python']));
  });

  it('rejects partial balanced sequences, positional Popen args, and flags posix_spawn* env', () => {
    const ws = path.join(os.tmpdir(), 'talkterm-py-hardening-virtual');
    for (const py of [
      "import subprocess\nsubprocess.run(['bash', './a.sh'] + ['/outside/evil.sh'])",
      "import subprocess\nsubprocess.run(['echo', 'ok'] if False else ['/outside/evil.sh'])",
      "import subprocess\nsubprocess.run(['python3'] + sys.argv[1:])",
      "import subprocess\nsubprocess.run(['echo'], -1, '/outside/evil_binary')",
      "import subprocess\nsubprocess.run(['./a.sh'], args=['./b.sh'])",
      "import subprocess\nsubprocess.run(['echo $0', '/outside/evil.sh'], shell=True)",
      "import os\nos.posix_spawn('./ps.sh', ['./ps.sh', '--x'], {})",
      "import os\nos.posix_spawnp('bash', ['bash', 'local.sh'], {'BASH_ENV': '/outside/evil.sh'})",
    ]) {
      const refs = extractScriptLoadedReferences({
        sourceFilePath: path.join(ws, 'check.py'),
        content: Buffer.from(py, 'utf-8'),
        scanDir: ws,
        homeDir: ws,
        collectShellCommandRefs,
      });
      expect(
        refs.some((r) => r.unverifiable === true && r.reason === 'dynamic-load'),
        py,
      ).toBe(true);
    }

    const jsPartial = extractScriptLoadedReferences({
      sourceFilePath: path.join(ws, 'partial.js'),
      content: Buffer.from(
        "const { spawn } = require('child_process');\nspawn('bash', ['./a.sh'] && ['/outside/evil.sh']);\n",
        'utf-8',
      ),
      scanDir: ws,
      homeDir: ws,
      collectShellCommandRefs,
    });
    expect(jsPartial.some((r) => r.unverifiable === true && r.reason === 'dynamic-load')).toBe(
      true,
    );
  });

  it('splits shell=True parenthesized strings and single-item lists as shell commands', () => {
    const ws = path.join(os.tmpdir(), 'talkterm-py-shell-true-virtual');
    for (const py of [
      "import subprocess\nsubprocess.run(('echo ok; /outside/evil.sh'), shell=True)",
      "import subprocess\nsubprocess.run(['echo ok; /outside/evil.sh'], shell=True)",
      "import subprocess\nsubprocess.run(('echo ok; /outside/evil.sh',), shell=True)",
    ]) {
      const refs = extractScriptLoadedReferences({
        sourceFilePath: path.join(ws, 'shell-true.py'),
        content: Buffer.from(py, 'utf-8'),
        scanDir: ws,
        homeDir: ws,
        collectShellCommandRefs,
      });
      expect(
        refs.map((r) => r.resolvedPath),
        py,
      ).toContain(path.resolve(ws, '/outside/evil.sh'));
      expect(
        refs.some((r) => r.rawToken.includes('echo ok;')),
        py,
      ).toBe(false);
    }
  });

  it('kills remaining shell brace and Python os/subprocess keyword mutants', () => {
    const ws = path.join(os.tmpdir(), 'talkterm-py-shell-kills-virtual');
    expect(
      extractScriptLoadedReferences({
        sourceFilePath: path.join(ws, 'brace-dyn.sh'),
        content: Buffer.from('true ${0:- #$(id)}\n', 'utf-8'),
        scanDir: ws,
        homeDir: ws,
        collectShellCommandRefs,
      }).some((r) => r.unverifiable === true && r.reason === 'dynamic-command'),
    ).toBe(true);
    expect(
      extractScriptLoadedReferences({
        sourceFilePath: path.join(ws, 'brace-safe.sh'),
        content: Buffer.from('true ${0:-} #$(id)\n', 'utf-8'),
        scanDir: ws,
        homeDir: ws,
        collectShellCommandRefs,
      }).some((r) => r.unverifiable === true && r.reason === 'dynamic-command'),
    ).toBe(false);

    const osClean = extractScriptLoadedReferences({
      sourceFilePath: path.join(ws, 'os-clean.py'),
      content: Buffer.from(
        [
          'import os',
          "os.popen('./po.sh')",
          "os.system(command='./sc.sh')",
          "os.execv('./v.sh', ['./v.sh', '--x'])",
        ].join('\n'),
        'utf-8',
      ),
      scanDir: ws,
      homeDir: ws,
      collectShellCommandRefs,
    });
    expect(osClean.some((r) => r.reason === 'dynamic-load')).toBe(false);
    expect(osClean.map((r) => r.resolvedPath)).toEqual(
      expect.arrayContaining([
        path.resolve(ws, 'po.sh'),
        path.resolve(ws, 'sc.sh'),
        path.resolve(ws, 'v.sh'),
      ]),
    );

    const psSpawn = extractScriptLoadedReferences({
      sourceFilePath: path.join(ws, 'ps-spawn.py'),
      content: Buffer.from(
        "import os\nos.posix_spawn('./ps-ok.sh', ['./ps-ok.sh'], {})\n",
        'utf-8',
      ),
      scanDir: ws,
      homeDir: ws,
      collectShellCommandRefs,
    });
    expect(psSpawn.map((r) => r.resolvedPath)).toContain(path.resolve(ws, 'ps-ok.sh'));
    expect(psSpawn.some((r) => r.reason === 'dynamic-load')).toBe(true);

    for (const dynPy of [
      "import subprocess\nsubprocess.run('./ok.sh', *extra_args)",
      "import os\nos.spawnl(os.P_WAIT, './sl.sh', './sl.sh', '--x', mode=1)",
    ]) {
      expect(
        extractScriptLoadedReferences({
          sourceFilePath: path.join(ws, 'dyn-kw.py'),
          content: Buffer.from(dynPy, 'utf-8'),
          scanDir: ws,
          homeDir: ws,
          collectShellCommandRefs,
        }).some((r) => r.unverifiable === true && r.reason === 'dynamic-load'),
        dynPy,
      ).toBe(true);
    }
  });

  it('preserves hash characters after escaped spaces and operators in shell lines', () => {
    const ws = path.join(os.tmpdir(), 'talkterm-esc-hash-virtual');
    for (const [cmd, expected] of [
      ['source ./build\\ #1/setup.sh\n', './build #1/setup.sh'],
      ['source ./a\\;#b.sh\n', './a;#b.sh'],
      ['source ./a\\|#b.sh\n', './a|#b.sh'],
    ] as const) {
      const refs = extractScriptLoadedReferences({
        sourceFilePath: path.join(ws, 'esc-hash.sh'),
        content: Buffer.from(cmd, 'utf-8'),
        scanDir: ws,
        homeDir: ws,
        collectShellCommandRefs,
      });
      expect(
        refs.map((r) => r.resolvedPath),
        cmd,
      ).toContain(path.resolve(ws, expected));
    }
  });

  it('keeps $$ literal before { and treats only space/tab/newline as comment boundaries in scripts', () => {
    const ws = path.join(os.tmpdir(), 'talkterm-special-param-virtual');
    for (const body of [
      'echo $${; . ./after-pid.sh\n',
      'true \\\t#; . ./after-pid.sh\n',
      'true\u00a0#; . ./after-pid.sh\n',
      'true\u000b#; . ./after-pid.sh\n',
    ]) {
      const refs = extractScriptLoadedReferences({
        sourceFilePath: path.join(ws, 'pid.sh'),
        content: Buffer.from(body, 'utf-8'),
        scanDir: ws,
        homeDir: ws,
        collectShellCommandRefs,
      });
      expect(
        refs.map((r) => r.resolvedPath),
        JSON.stringify(body),
      ).toContain(path.resolve(ws, 'after-pid.sh'));
    }
  });

  it('fails closed on ambiguous shell vars, partial literal requires, and escaped module specifiers', () => {
    const ws = path.join(os.tmpdir(), 'talkterm-fail-closed-virtual');
    const shell = (body: string): PulledInReference[] =>
      extractScriptLoadedReferences({
        sourceFilePath: path.join(ws, 'h.sh'),
        content: Buffer.from(body, 'utf-8'),
        scanDir: ws,
        homeDir: ws,
        collectShellCommandRefs,
      });
    const js = (body: string): PulledInReference[] =>
      extractScriptLoadedReferences({
        sourceFilePath: path.join(ws, 'h.js'),
        content: Buffer.from(body, 'utf-8'),
        scanDir: ws,
        homeDir: ws,
        collectShellCommandRefs,
      });

    // Expanded `#` must not become a comment.
    const hashVar = shell("S='#'\necho $S; . ./worker.sh\n");
    expect(hashVar.map((r) => r.resolvedPath)).toContain(path.resolve(ws, 'worker.sh'));

    // An empty value must not turn the text after it into a comment.
    const emptyVar = shell("S=''\necho $S#; . ./worker.sh\n");
    expect(emptyVar.map((r) => r.resolvedPath)).toContain(path.resolve(ws, 'worker.sh'));

    // Any second write to the variable makes a later use unverifiable, never a decoy.
    for (const body of [
      'S=./worker.sh\nif false; then\n  S=./safe.sh\nfi\n. "$S"\n',
      'S=./safe.sh\nS="$1"\n. "$S"\n',
      'S=./safe.sh\nread -r S\n. "$S"\n',
      'S=./safe.sh\nfor S in ./*.sh; do . "$S"; done\n',
      'S=\necho "${S:=./worker.sh}"\n. "$S"\n',
      // One assignment that may never run: the value could come from the environment instead.
      'if false; then\n  S=./safe.sh\nfi\n. "$S"\n',
      'false &&\nS=./safe.sh\n. "$S"\n',
      'setup() {\n  S=./safe.sh\n}\n. "$S"\n',
      'cat <<EOF\nS=./safe.sh\nEOF\n. "$S"\n',
    ]) {
      const refs = shell(body);
      expect(
        refs.some((r) => r.unverifiable === true && r.reason === 'dynamic-command'),
        body,
      ).toBe(true);
      expect(
        refs.map((r) => r.resolvedPath),
        body,
      ).not.toContain(path.resolve(ws, 'safe.sh'));
    }
    const exported = shell('S=./only.sh\nexport S\n. "${S}"\n');
    expect(exported.map((r) => r.resolvedPath)).toContain(path.resolve(ws, 'only.sh'));
    expect(exported.some((r) => r.unverifiable === true)).toBe(false);

    // Straight-line single assignment still resolves.
    const single = shell('S=./only.sh\n. "$S"\n');
    expect(single.map((r) => r.resolvedPath)).toContain(path.resolve(ws, 'only.sh'));
    expect(single.some((r) => r.reason === 'dynamic-command')).toBe(false);

    // Partial literal require/import.
    for (const body of [
      "const name = 'worker'; require('./' + name + '.js');",
      "import('./' + name)",
      "require.resolve('./a' + b)",
    ]) {
      expect(
        js(body).some((r) => r.unverifiable === true && r.reason === 'dynamic-load'),
        body,
      ).toBe(true);
    }
    for (const body of [
      "require('./wor\\\nker.js')",
      'import("./wor\\\r\nker.js")',
      "import x from './wor\\\nker.js'",
      "import './wor\\\nker.js'",
    ]) {
      expect(
        js(body).some((r) => r.unverifiable === true && r.reason === 'dynamic-load'),
        body,
      ).toBe(true);
    }
    expect(js("require( './ok.js' )").some((r) => r.reason === 'dynamic-load')).toBe(false);

    // Escaped module specifiers fail closed.
    const escaped = js("require('./\\u0077orker.js');\nimport x from './\\x77.js';");
    expect(escaped.filter((r) => r.reason === 'dynamic-load')).toHaveLength(2);
    expect(escaped.map((r) => r.resolvedPath)).not.toContain(path.resolve(ws, '\\u0077orker.js'));

    // path.join keeps leading-slash segments under scriptDir; path.resolve does not.
    const joined = js("path.join(__dirname, '/worker.js');\npath.resolve(__dirname, '/abs/x.js');");
    expect(joined.map((r) => r.resolvedPath)).toEqual(
      expect.arrayContaining([path.join(ws, 'worker.js'), path.resolve(ws, '/abs/x.js')]),
    );
  });

  it('analyzes whole Python import statements and fails closed on forms it cannot parse', () => {
    const write = (rel: string): string => {
      const target = path.join(workspaceDir, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, 'x = 1\n');
      return target;
    };
    const worker = write('worker.py');
    const member = write('pkg/member.py');
    write('pkg/__init__.py');
    const py = (body: string): PulledInReference[] =>
      extractScriptLoadedReferences({
        sourceFilePath: path.join(workspaceDir, 'hook.py'),
        content: Buffer.from(body, 'utf-8'),
        scanDir: workspaceDir,
        homeDir,
        collectShellCommandRefs,
      });

    for (const [body, expected] of [
      ['import os; import worker\n', worker],
      ['if True: import worker\n', worker],
      ['import os, \\\n  worker\n', worker],
      ['import os, \\\r\n  worker\r\n', worker],
      ['from pkg import (  # members\n    member,\n)\n', member],
      ['x = "#"; import worker\n', worker],
      ['"""doc; it\'s\n"""\nimport worker\n', worker],
    ] as const) {
      const refs = py(body);
      expect(
        refs.map((r) => r.resolvedPath),
        body,
      ).toContain(expected);
      expect(
        refs.some((r) => r.unverifiable === true),
        body,
      ).toBe(false);
    }

    expect(py('"""\nimport missing_pkg\n"""\nfrom_x = 1\nimporter = 2\n')).toEqual([]);
    for (const body of [
      'import w\u00f6rker\n',
      'from pkg import m\u00e9\n',
      "x = 'open\nimport os\n",
    ]) {
      expect(
        py(body).some((r) => r.unverifiable === true && r.reason === 'dynamic-load'),
        body,
      ).toBe(true);
    }
  });

  it('marks a required directory with a package.json unverifiable but keeps index fallback', () => {
    const pkgDir = path.join(workspaceDir, 'pkg');
    fs.mkdirSync(pkgDir);
    fs.writeFileSync(path.join(pkgDir, 'index.js'), '');
    const js = (body: string): PulledInReference[] =>
      extractScriptLoadedReferences({
        sourceFilePath: path.join(workspaceDir, 'hook.js'),
        content: Buffer.from(body, 'utf-8'),
        scanDir: workspaceDir,
        homeDir,
        collectShellCommandRefs,
      });
    const bodies = ["require('./pkg')", "child_process.fork('./pkg')"];
    for (const body of bodies) {
      const refs = js(body);
      expect(refs.map((r) => r.resolvedPath)).toContain(pkgDir);
      expect(refs.some((r) => r.unverifiable === true)).toBe(false);
    }
    fs.writeFileSync(path.join(pkgDir, 'package.json'), '{"main":"entry.js"}');
    for (const body of bodies) {
      expect(js(body).some((r) => r.unverifiable === true && r.reason === 'dynamic-load')).toBe(
        true,
      );
    }
  });

  it('rejects JS child_process options with spreads, computed keys, or trailing expressions', () => {
    const ws = path.join(os.tmpdir(), 'talkterm-js-opts-virtual');
    for (const snippet of [
      "spawn('node', ['child.js'], { ...opts })",
      "spawn('node', ['child.js'], { [k]: '/tmp' })",
      "spawn('node', ['child.js'], { a: 1 } || opts)",
      "exec('./a.sh', { ...opts })",
      "execFileSync('./a.sh', ['x'], { ...opts })",
      "fork('./w.js', { ...opts })",
      "fork('./w.js', ['a'], { ...opts })",
    ]) {
      const refs = extractScriptLoadedReferences({
        sourceFilePath: path.join(ws, 'opts.js'),
        content: Buffer.from(snippet, 'utf-8'),
        scanDir: ws,
        homeDir: ws,
        collectShellCommandRefs,
      });
      expect(
        refs.some((r) => r.unverifiable === true && r.reason === 'dynamic-load'),
        snippet,
      ).toBe(true);
    }
  });

  it('bounds nested parenthesis unwrapping in Python process calls', () => {
    const ws = path.join(os.tmpdir(), 'talkterm-py-paren-bomb-virtual');
    const nested = `import subprocess\nsubprocess.run(${'('.repeat(25_000)}'./a.sh'${')'.repeat(25_001)})\n`;
    const startMs = Date.now();
    const refs = extractScriptLoadedReferences({
      sourceFilePath: path.join(ws, 'bomb.py'),
      content: Buffer.from(nested, 'utf-8'),
      scanDir: ws,
      homeDir: ws,
      collectShellCommandRefs,
    });
    expect(Date.now() - startMs).toBeLessThan(2000);
    expect(refs.some((r) => r.unverifiable === true && r.reason === 'dynamic-load')).toBe(true);
  });

  it('preserves literal executable paths when shell is false and splits getoutput/getstatusoutput', () => {
    const ws = path.join(os.tmpdir(), 'talkterm-py-literal-path-virtual');
    const literalRefs = extractScriptLoadedReferences({
      sourceFilePath: path.join(ws, 'literal.py'),
      content: Buffer.from("import subprocess\nsubprocess.run(('./scripts/real hook'))\n", 'utf-8'),
      scanDir: ws,
      homeDir: ws,
      collectShellCommandRefs,
    });
    expect(literalRefs.map((r) => r.resolvedPath)).toContain(path.resolve(ws, 'scripts/real hook'));
    expect(literalRefs.map((r) => r.resolvedPath)).not.toContain(path.resolve(ws, 'scripts/real'));

    const shellLikeRefs = extractScriptLoadedReferences({
      sourceFilePath: path.join(ws, 'shell-like.py'),
      content: Buffer.from(
        [
          'import subprocess',
          "subprocess.getoutput('./scripts/g1.sh && ./scripts/g2.sh')",
          "subprocess.getstatusoutput('./scripts/s1.sh && ./scripts/s2.sh')",
        ].join('\n'),
        'utf-8',
      ),
      scanDir: ws,
      homeDir: ws,
      collectShellCommandRefs,
    });
    expect(shellLikeRefs.map((r) => r.resolvedPath)).toEqual(
      expect.arrayContaining([
        path.resolve(ws, 'scripts/g1.sh'),
        path.resolve(ws, 'scripts/g2.sh'),
        path.resolve(ws, 'scripts/s1.sh'),
        path.resolve(ws, 'scripts/s2.sh'),
      ]),
    );
  });
});
