import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Parser from 'web-tree-sitter';
import type { AstSymbol } from '../shared/types.ts';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

const EXT_TO_LANG: Record<string, string> = {
  '.java': 'java',
  '.kt': 'kotlin',
  '.kts': 'kotlin',
  '.ts': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.tsx': 'tsx',
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.jsx': 'javascript',
  '.go': 'go',
  '.py': 'python',
  '.rs': 'rust',
};

export interface AstExtractionResult {
  engine: 'tree-sitter' | 'none' | 'unavailable';
  lang: string;
  symbols: AstSymbol[];
}

let initPromise: Promise<void> | null = null;
const languageCache = new Map<string, Parser.Language | null>();
const languageLoading = new Map<string, Promise<Parser.Language | null>>();
const parseCache = new Map<string, { key: string; result: AstExtractionResult }>();

function findWasmFile(filename: string): string | null {
  const candidates = [
    join(MODULE_DIR, 'wasm', filename),
    join(MODULE_DIR, '../wasm', filename),
    join(MODULE_DIR, '../../node_modules/web-tree-sitter', filename),
    join(MODULE_DIR, '../../node_modules/tree-sitter-wasms/out', filename),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

async function ensureInit(): Promise<void> {
  if (!initPromise) {
    const coreWasm = findWasmFile('tree-sitter.wasm');
    initPromise = Parser.init(
      coreWasm
        ? {
            locateFile(scriptName: string) {
              return findWasmFile(scriptName) || coreWasm;
            },
          }
        : undefined,
    ).catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  await initPromise;
}

async function getLanguage(lang: string): Promise<Parser.Language | null> {
  if (languageCache.has(lang)) return languageCache.get(lang) ?? null;
  const inflight = languageLoading.get(lang);
  if (inflight) return inflight;

  const task = (async (): Promise<Parser.Language | null> => {
    try {
      await ensureInit();
      const wasmPath = findWasmFile(`tree-sitter-${lang}.wasm`);
      if (!wasmPath) {
        languageCache.set(lang, null);
        return null;
      }
      const loaded = await Parser.Language.load(wasmPath);
      languageCache.set(lang, loaded);
      return loaded;
    } catch (err) {
      console.warn(`[ast-parser] failed to load language ${lang}:`, err instanceof Error ? err.message : err);
      return null;
    } finally {
      languageLoading.delete(lang);
    }
  })();
  languageLoading.set(lang, task);
  return task;
}

function compactText(text: unknown, maxLen = 72): string {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

function extractJavaParams(paramsNode: Parser.SyntaxNode | null): string {
  if (!paramsNode) return '';
  const parts: string[] = [];
  for (const child of paramsNode.namedChildren) {
    if (child.type === 'formal_parameter' || child.type === 'spread_parameter') {
      const typeNode = child.childForFieldName('type') || child.namedChildren[0];
      const nameNode = child.childForFieldName('name');
      if (typeNode) parts.push(compactText(typeNode.text, 28));
      else if (nameNode) parts.push(nameNode.text);
    }
  }
  return compactText(parts.join(', '), 64);
}

function walkJava(node: Parser.SyntaxNode, classStack: string[], out: AstSymbol[]): void {
  const type = node.type;

  if (
    type === 'class_declaration'
    || type === 'interface_declaration'
    || type === 'enum_declaration'
    || type === 'record_declaration'
    || type === 'annotation_type_declaration'
  ) {
    const nameNode = node.childForFieldName('name');
    const className = nameNode ? nameNode.text : '<anonymous>';
    const fullClass = classStack.length ? `${classStack.join('.')}.${className}` : className;
    out.push({
      kind: 'class',
      name: className,
      className: classStack.join('.'),
      fullName: fullClass,
      params: '',
      returnType: '',
      startLine: node.startPosition.row + 1,
      endLine: node.endPosition.row + 1,
      nameLine: (nameNode ? nameNode.startPosition.row : node.startPosition.row) + 1,
    });
    const nextStack = [...classStack, className];
    for (const child of node.namedChildren) walkJava(child, nextStack, out);
    return;
  }

  if (
    type === 'method_declaration'
    || type === 'constructor_declaration'
    || type === 'compact_constructor_declaration'
  ) {
    const nameNode = node.childForFieldName('name');
    const paramsNode = node.childForFieldName('parameters');
    const retNode = node.childForFieldName('type');
    const name = nameNode ? nameNode.text : (classStack[classStack.length - 1] || '<init>');
    const kind = type === 'method_declaration' ? 'method' : 'constructor';
    const params = extractJavaParams(paramsNode);
    const className = classStack.join('.');
    out.push({
      kind,
      name,
      className,
      fullName: className ? `${className}.${name}` : name,
      params,
      returnType: retNode ? compactText(retNode.text, 30) : '',
      startLine: node.startPosition.row + 1,
      endLine: node.endPosition.row + 1,
      nameLine: (nameNode ? nameNode.startPosition.row : node.startPosition.row) + 1,
    });
    for (const child of node.namedChildren) walkJava(child, classStack, out);
    return;
  }

  for (const child of node.namedChildren) walkJava(child, classStack, out);
}

function walkPython(
  node: Parser.SyntaxNode,
  classStack: string[],
  out: AstSymbol[],
  decoratorStartLine: number | null = null,
): void {
  const type = node.type;

  // Decorated classes or functions (@app.get, @staticmethod, @dataclass, etc.)
  if (type === 'decorated_definition') {
    const startLine = node.startPosition.row + 1;
    const defNode = node.childForFieldName('definition')
      || node.namedChildren.find((c) => c.type === 'function_definition' || c.type === 'class_definition');
    if (defNode) {
      walkPython(defNode, classStack, out, startLine);
      return;
    }
  }

  if (type === 'class_definition') {
    const nameNode = node.childForFieldName('name');
    const cls = nameNode ? nameNode.text : '';
    if (cls) {
      const parentClass = classStack.join('.');
      out.push({
        kind: 'class',
        name: cls,
        className: parentClass,
        fullName: parentClass ? `${parentClass}.${cls}` : cls,
        params: '',
        returnType: '',
        startLine: decoratorStartLine ?? (node.startPosition.row + 1),
        endLine: node.endPosition.row + 1,
        nameLine: (nameNode ? nameNode.startPosition.row : node.startPosition.row) + 1,
      });
    }
    const nextStack = cls ? [...classStack, cls] : classStack;
    for (const child of node.namedChildren) walkPython(child, nextStack, out, null);
    return;
  }

  if (type === 'function_definition') {
    const nameNode = node.childForFieldName('name');
    const paramsNode = node.childForFieldName('parameters');
    const name = nameNode ? nameNode.text : '';
    if (name) {
      const className = classStack.join('.');
      const rawParams = paramsNode ? paramsNode.text.replace(/^\(|\)$/g, '') : '';
      out.push({
        kind: className ? 'method' : 'function',
        name,
        className,
        fullName: className ? `${className}.${name}` : name,
        params: compactText(rawParams, 56),
        returnType: '',
        startLine: decoratorStartLine ?? (node.startPosition.row + 1),
        endLine: node.endPosition.row + 1,
        nameLine: (nameNode ? nameNode.startPosition.row : node.startPosition.row) + 1,
      });
    }
    // Recurse for nested helper functions/classes inside functions (reset classStack so local defs do not inherit enclosing class)
    for (const child of node.namedChildren) walkPython(child, [], out, null);
    return;
  }

  for (const child of node.namedChildren) walkPython(child, classStack, out, null);
}

function unwrapJsCallable(valNode: Parser.SyntaxNode | null | undefined, depth = 0): Parser.SyntaxNode | null {
  if (!valNode || depth > 4) return null;
  if (
    valNode.type === 'arrow_function'
    || valNode.type === 'function_expression'
    || valNode.type === 'generator_function'
    || valNode.type === 'function'
  ) {
    return valNode;
  }
  // Recursively unwrap common React/Vue wrappers: memo(forwardRef((props, ref) => ...)), defineComponent(...)
  if (valNode.type === 'call_expression') {
    const fnText = valNode.childForFieldName('function')?.text || '';
    if (/(?:^|\.)(?:memo|forwardRef|useCallback|debounce|throttle|defineComponent)$/.test(fnText)) {
      const argsNode = valNode.childForFieldName('arguments');
      const firstArg = argsNode?.namedChildren?.[0];
      return unwrapJsCallable(firstArg, depth + 1);
    }
  }
  return null;
}

function walkGeneric(node: Parser.SyntaxNode, lang: string, classStack: string[], out: AstSymbol[]): void {
  const type = node.type;
  let childClassStack = classStack;

  if (
    type === 'class_declaration'
    || type === 'abstract_class_declaration'
    || type === 'object_declaration'
    || type === 'interface_declaration'
    || type === 'struct_item'
    || type === 'trait_item'
  ) {
    const nameNode = node.childForFieldName('name')
      || node.namedChildren.find((c) => /^(?:identifier|type_identifier|simple_identifier)$/.test(c.type));
    const cls = nameNode ? nameNode.text : '';
    if (cls) {
      const parentClass = classStack.join('.');
      out.push({
        kind: 'class',
        name: cls,
        className: parentClass,
        fullName: parentClass ? `${parentClass}.${cls}` : cls,
        params: '',
        returnType: '',
        startLine: node.startPosition.row + 1,
        endLine: node.endPosition.row + 1,
        nameLine: (nameNode ? nameNode.startPosition.row : node.startPosition.row) + 1,
      });
    }
    const nextStack = cls ? [...classStack, cls] : classStack;
    for (const child of node.namedChildren) walkGeneric(child, lang, nextStack, out);
    return;
  }

  if (lang === 'rust' && type === 'impl_item') {
    const typeNode = node.childForFieldName('type');
    const cls = typeNode ? compactText(typeNode.text, 32) : '';
    const nextStack = cls ? [...classStack, cls] : classStack;
    for (const child of node.namedChildren) walkGeneric(child, lang, nextStack, out);
    return;
  }

  if (
    type === 'function_declaration'
    || type === 'generator_function_declaration'
    || type === 'function_signature'
    || type === 'method_definition'
    || type === 'method_declaration'
    || type === 'abstract_method_signature'
    || (type === 'method_signature' && (node.parent?.type === 'interface_body' || node.parent?.type === 'class_body'))
    || type === 'function_item'
    || type === 'function_signature_item'
    || type === 'secondary_constructor'
  ) {
    const nameNode = node.childForFieldName('name')
      || node.namedChildren.find((c) => /^(?:identifier|property_identifier|simple_identifier)$/.test(c.type));
    const paramsNode = node.childForFieldName('parameters')
      || node.namedChildren.find((c) => /parameters/.test(c.type));
    let className = classStack.join('.');

    if (lang === 'go' && type === 'method_declaration') {
      const recv = node.childForFieldName('receiver');
      if (recv) {
        // Strip pointer `*` and generic type params `[K, V]` before extracting receiver struct name
        const cleaned = recv.text.replace(/\[[^\]]*\]/g, '').replace(/\*/g, '').trim();
        const m = /([A-Za-z_][A-Za-z0-9_]*)\s*\)?$/.exec(cleaned);
        if (m) className = m[1];
      }
    }

    const name = nameNode ? nameNode.text : (type === 'secondary_constructor' ? 'constructor' : '');
    if (name) {
      const rawParams = paramsNode ? paramsNode.text.replace(/^\(|\)$/g, '') : '';
      out.push({
        kind: name === 'constructor' ? 'constructor' : (className ? 'method' : 'function'),
        name,
        className,
        fullName: className ? `${className}.${name}` : name,
        params: compactText(rawParams, 56),
        returnType: '',
        startLine: node.startPosition.row + 1,
        endLine: node.endPosition.row + 1,
        nameLine: (nameNode ? nameNode.startPosition.row : node.startPosition.row) + 1,
      });
    }
    // Reset classStack inside function/method bodies so nested local defs do not inherit enclosing class
    childClassStack = [];
  }

  // JS/TS const/let arrow functions, React components, class arrow fields, and object property functions
  if (lang === 'javascript' || lang === 'typescript' || lang === 'tsx') {
    if (type === 'variable_declarator') {
      const nameNode = node.childForFieldName('name');
      const callable = unwrapJsCallable(node.childForFieldName('value'));
      if (nameNode && callable) {
        const paramsNode = callable.childForFieldName('parameters') || callable.childForFieldName('parameter');
        const rawParams = paramsNode ? paramsNode.text.replace(/^\(|\)$/g, '') : '';
        const className = classStack.join('.');
        out.push({
          kind: 'function',
          name: nameNode.text,
          className,
          fullName: className ? `${className}.${nameNode.text}` : nameNode.text,
          params: compactText(rawParams, 56),
          returnType: '',
          startLine: node.startPosition.row + 1,
          endLine: callable.endPosition.row + 1,
          nameLine: nameNode.startPosition.row + 1,
        });
      }
    } else if (type === 'public_field_definition' || type === 'field_definition') {
      const nameNode = node.childForFieldName('name') || node.childForFieldName('property');
      const callable = unwrapJsCallable(node.childForFieldName('value'));
      if (nameNode && callable) {
        const name = nameNode.text.replace(/^['"]|['"]$/g, '');
        const paramsNode = callable.childForFieldName('parameters') || callable.childForFieldName('parameter');
        const rawParams = paramsNode ? paramsNode.text.replace(/^\(|\)$/g, '') : '';
        const className = classStack.join('.');
        out.push({
          kind: 'method',
          name,
          className,
          fullName: className ? `${className}.${name}` : name,
          params: compactText(rawParams, 56),
          returnType: '',
          startLine: node.startPosition.row + 1,
          endLine: callable.endPosition.row + 1,
          nameLine: nameNode.startPosition.row + 1,
        });
      }
    } else if (type === 'pair') {
      const keyNode = node.childForFieldName('key');
      const callable = unwrapJsCallable(node.childForFieldName('value'));
      if (keyNode && callable && (keyNode.type === 'property_identifier' || keyNode.type === 'string')) {
        const name = keyNode.text.replace(/^['"]|['"]$/g, '');
        const paramsNode = callable.childForFieldName('parameters') || callable.childForFieldName('parameter');
        const rawParams = paramsNode ? paramsNode.text.replace(/^\(|\)$/g, '') : '';
        const className = classStack.join('.');
        out.push({
          kind: 'method',
          name,
          className,
          fullName: className ? `${className}.${name}` : name,
          params: compactText(rawParams, 56),
          returnType: '',
          startLine: node.startPosition.row + 1,
          endLine: callable.endPosition.row + 1,
          nameLine: keyNode.startPosition.row + 1,
        });
      }
    }
  }

  if (
    type === 'arrow_function'
    || type === 'function_expression'
    || type === 'generator_function'
    || type === 'function'
  ) {
    childClassStack = [];
  }

  for (const child of node.namedChildren) walkGeneric(child, lang, childClassStack, out);
}

export async function extractAstSymbols(sourceText: string, absPath: string): Promise<AstExtractionResult> {
  const ext = extname(absPath).toLowerCase();
  const lang = EXT_TO_LANG[ext];
  if (!lang || !sourceText) return { engine: 'none', lang: ext || 'text', symbols: [] };

  const cacheKey = `${lang}:${createHash('sha1').update(sourceText).digest('hex')}`;
  const hit = parseCache.get(absPath);
  if (hit && hit.key === cacheKey) {
    return hit.result;
  }

  const language = await getLanguage(lang);
  if (!language) {
    return { engine: 'unavailable', lang, symbols: [] };
  }

  const parser = new Parser();
  let tree: Parser.Tree | null = null;
  const symbols: AstSymbol[] = [];

  try {
    parser.setLanguage(language);
    tree = parser.parse(sourceText);
    if (lang === 'java') {
      walkJava(tree.rootNode, [], symbols);
    } else if (lang === 'python') {
      walkPython(tree.rootNode, [], symbols, null);
    } else {
      walkGeneric(tree.rootNode, lang, [], symbols);
    }
  } finally {
    tree?.delete();
    parser.delete();
  }

  const result: AstExtractionResult = {
    engine: 'tree-sitter',
    lang,
    symbols,
  };

  if (cacheKey) {
    parseCache.set(absPath, { key: cacheKey, result });
    if (parseCache.size > 300) {
      const oldest = parseCache.keys().next().value;
      if (oldest !== undefined) parseCache.delete(oldest);
    }
  }
  return result;
}
