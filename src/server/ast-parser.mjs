import { existsSync, statSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Parser from 'web-tree-sitter';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

const EXT_TO_LANG = {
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

let initPromise = null;
const languageCache = new Map(); // lang -> Parser.Language | null
const parseCache = new Map(); // absPath -> { key, result }

function findWasmFile(filename) {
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

async function ensureInit() {
  if (!initPromise) {
    const coreWasm = findWasmFile('tree-sitter.wasm');
    initPromise = Parser.init(
      coreWasm
        ? {
            locateFile(scriptName) {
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

async function getLanguage(lang) {
  if (languageCache.has(lang)) return languageCache.get(lang);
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
    console.warn(`[ast-parser] failed to load language ${lang}:`, err?.message || err);
    return null;
  }
}

function compactText(text, maxLen = 72) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

function extractJavaParams(paramsNode) {
  if (!paramsNode) return '';
  const parts = [];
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

function walkJava(node, classStack, out) {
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

function walkPython(node, classStack, out, decoratorStartLine = null) {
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
    // Recurse for nested helper functions/classes inside functions
    for (const child of node.namedChildren) walkPython(child, classStack, out, null);
    return;
  }

  for (const child of node.namedChildren) walkPython(child, classStack, out, null);
}

function unwrapJsCallable(valNode, depth = 0) {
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

function walkGeneric(node, lang, classStack, out) {
  const type = node.type;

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
    || type === 'method_definition'
    || type === 'method_declaration'
    || type === 'function_item'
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

  for (const child of node.namedChildren) walkGeneric(child, lang, classStack, out);
}

export async function extractAstSymbols(sourceText, absPath) {
  const ext = extname(absPath).toLowerCase();
  const lang = EXT_TO_LANG[ext];
  if (!lang || !sourceText) return { engine: 'none', lang: ext || 'text', symbols: [] };

  let cacheKey = '';
  try {
    const st = statSync(absPath);
    cacheKey = `${st.mtimeMs}:${st.size}:${sourceText.length}:${sourceText.slice(0, 32)}:${sourceText.slice(-32)}`;
    const hit = parseCache.get(absPath);
    if (hit && hit.key === cacheKey) {
      return hit.result;
    }
  } catch {
    // ignore stat failure (e.g. in-memory test)
  }

  const language = await getLanguage(lang);
  if (!language) {
    return { engine: 'unavailable', lang, symbols: [] };
  }

  const parser = new Parser();
  let tree = null;
  const symbols = [];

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

  const result = {
    engine: 'tree-sitter',
    lang,
    symbols,
  };

  if (cacheKey) {
    parseCache.set(absPath, { key: cacheKey, result });
    if (parseCache.size > 300) {
      parseCache.delete(parseCache.keys().next().value);
    }
  }
  return result;
}
