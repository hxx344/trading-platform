// Source-only inspection. Never import a service, execute a helper, or open an account/database.
import { readdirSync, readFileSync } from 'node:fs';
import { join, posix, relative, sep } from 'node:path';
import ts from 'typescript';

export interface Dependencies {
  values: Set<string>;
  types: Set<string>;
  dynamic: Set<string>;
  programs: Set<string>;
  indirectWorkers: string[];
}

const programFile = /\.(?:[cm]?[jt]s|py)$/;
const implementation = /\.[cm]?[jt]s$/;
const declaration = /\.d\.[cm]?ts$/;

function programUrl(node: ts.Expression | undefined): ts.StringLiteralLike | undefined {
  if (!node || !ts.isNewExpression(node) || !ts.isIdentifier(node.expression) || node.expression.text !== 'URL') return;
  const [file, base] = node.arguments ?? [];
  if (file && ts.isStringLiteralLike(file) && /^\.{1,2}\//.test(file.text) && programFile.test(file.text)
    && base && ts.isPropertyAccessExpression(base) && base.name.text === 'url'
    && ts.isMetaProperty(base.expression) && base.expression.keywordToken === ts.SyntaxKind.ImportKeyword) return file;
}

export function readDependencies(file: string, text: string): Dependencies {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  const deps: Dependencies = { values: new Set(), types: new Set(), dynamic: new Set(), programs: new Set(), indirectWorkers: [] };
  function record(targets: Set<string>, literal: ts.Node | undefined) {
    if (literal && ts.isStringLiteralLike(literal) && /^\.{1,2}\//.test(literal.text)) {
      targets.add(posix.join(posix.dirname(file), literal.text));
    }
  }
  function visit(node: ts.Node) {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      record(clause?.isTypeOnly ? deps.types : deps.values, node.moduleSpecifier);
      const named = clause?.namedBindings;
      // Node erases an inline named type but retains the module load, even for "import { type T }".
      if (named && ts.isNamedImports(named) && named.elements.some(item => item.isTypeOnly)) record(deps.types, node.moduleSpecifier);
    } else if (ts.isExportDeclaration(node)) {
      record(node.isTypeOnly ? deps.types : deps.values, node.moduleSpecifier);
      const named = node.exportClause;
      if (named && ts.isNamedExports(named) && named.elements.some(item => item.isTypeOnly)) record(deps.types, node.moduleSpecifier);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      record(node.isTypeOnly ? deps.types : deps.values, node.moduleReference.expression);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      record(deps.types, node.argument.literal);
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
      || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      const specifier = node.arguments[0];
      if (!specifier || !ts.isStringLiteralLike(specifier)) {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
        throw new Error(file + ':' + (line + 1) + ' 非字面量模块加载，需要明确运行时目标');
      }
      record(node.expression.kind === ts.SyntaxKind.ImportKeyword ? deps.dynamic : deps.values, specifier);
    } else if (ts.isNewExpression(node)) {
      // Also finds a URL passed to a worker factory. Loading it in another thread is not an import cycle.
      record(deps.programs, programUrl(node));
      if (ts.isIdentifier(node.expression) && node.expression.text === 'Worker') {
        const target = node.arguments?.[0];
        if (!programUrl(target)) deps.indirectWorkers.push(target?.getText(source) ?? '<missing>');
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return deps;
}

export function readSourceGraph(root: string): Map<string, Dependencies> {
  const graph = new Map<string, Dependencies>();
  for (const entry of readdirSync(join(root, 'src'), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !implementation.test(entry.name) || declaration.test(entry.name)) continue;
    const path = join(entry.parentPath, entry.name);
    const file = relative(root, path).split(sep).join('/');
    // CI generates the pinned Go runtime alongside the WASM. It is shipped and fingerprinted by the executor and DEX packager.
    if (file === 'src/core/lighter-signer/wasm_exec.js') continue;
    graph.set(file, readDependencies(file, readFileSync(path, 'utf8')));
  }
  return graph;
}

export function runtimeGraph(source: ReadonlyMap<string, Dependencies>): Map<string, Set<string>> {
  const graph = new Map<string, Set<string>>();
  for (const [file, deps] of source) {
    const targets = new Set([...deps.values, ...deps.dynamic]);
    for (const target of targets) {
      if (!source.has(target)) throw new Error(file + ' -> ' + target + ' 无法解析为 src 内的实现文件');
    }
    graph.set(file, targets);
  }
  return graph;
}

/** Every edge on a cycle, including self-edges and a new shortcut inside a known cycle. */
export function cycleEdges(graph: ReadonlyMap<string, Set<string>>): Set<string> {
  const edges = new Set<string>();
  for (const start of graph.keys()) {
    const reachable = new Set([start]);
    for (const from of reachable) {
      for (const to of graph.get(from)!) {
        if (to === start) edges.add(from + ' -> ' + to);
        reachable.add(to);
      }
    }
  }
  return edges;
}
