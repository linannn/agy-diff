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

const COMMENT_NODE_RE = /(?:comment)/i;
const STRING_NODE_RE = /(?:string|char_literal|character_literal|template_string|string_fragment|string_content|raw_string|interpreted_string)/i;
const INTERPOLATION_NODE_RE = /(?:template_substitution|^interpolation$|interpolated_expression|interpolated_identifier|line_string_expression|multi_line_string_expression)/i;
const IMPORT_EXPORT_RE = /(?:^import_|^export_clause$|^export_specifier$|use_declaration|package_clause|package_declaration|package_header|namespace_import)/i;
const BODY_BOUNDARY_RE = /(?:statement_block|^block$|^function_body$|^class_body$|^declaration_list$|^arrow_function$|^function_expression$|^lambda_expression$|^closure_expression$)/i;
const TYPE_NODE_RE = /(?:^type_identifier$|^generic_type$|extends_clause|implements_clause|super_interfaces|superclass|type_annotation|type_arguments|class_heritage|user_type|delegation_specifier)/i;
const DEF_CONTAINER_RE = /(?:^function_declaration$|^generator_function_declaration$|^method_declaration$|^method_definition$|^constructor_declaration$|^compact_constructor_declaration$|^secondary_constructor$|^function_definition$|^function_item$|^class_declaration$|^abstract_class_declaration$|^class_definition$|^object_declaration$|^interface_declaration$|^enum_declaration$|^record_declaration$|^annotation_type_declaration$|^struct_item$|^trait_item$|^type_spec$|^variable_declarator$|^public_field_definition$|^field_definition$|^pair$)/i;
const PARAM_CONTAINER_RE = /(?:^formal_parameter$|^spread_parameter$|^required_parameter$|^optional_parameter$|^parameter_declaration$|^parameter$|^typed_parameter$|^default_parameter$|^typed_default_parameter$|^simple_parameter$|^rest_pattern$)/i;
const PARAM_LIST_RE = /(?:^formal_parameters$|^parameters$|^function_value_parameters$)/i;

const KIND_PRIORITY = { call: 4, type: 3, ref: 2, import: 1 };

function findEnclosingSymbolForNode(symbols, lineNum, leafNode = null) {
  // Prefer exact AST enclosing callable/class start line so two functions on one line resolve accurately
  if (leafNode) {
    let cur = leafNode.parent;
    while (cur) {
      if (/^(?:function_declaration|generator_function_declaration|method_declaration|method_definition|constructor_declaration|function_definition|function_item|variable_declarator|public_field_definition|field_definition)$/.test(cur.type || '')) {
        const startRow = cur.startPosition.row + 1;
        const endRow = cur.endPosition.row + 1;
        const nodeName = cur.childForFieldName?.('name')?.text
          || cur.childForFieldName?.('property')?.text
          || cur.namedChildren?.find((c) => /^(?:identifier|property_identifier|simple_identifier)$/.test(c.type))?.text
          || '';
        const exact = symbols.find(
          (s) => s.kind !== 'class' && s.startLine === startRow && s.endLine === endRow && (!nodeName || s.name === nodeName),
        );
        if (exact) return exact;
      }
      cur = cur.parent;
    }
  }
  let best = null;
  for (const s of symbols) {
    if (s.kind === 'class') continue;
    if (lineNum >= s.startLine && lineNum <= s.endLine) {
      if (!best || (s.endLine - s.startLine) < (best.endLine - best.startLine)) {
        best = s;
      }
    }
  }
  if (best) return best;
  for (const s of symbols) {
    if (s.kind !== 'class') continue;
    if (lineNum >= s.startLine && lineNum <= s.endLine) {
      if (!best || (s.endLine - s.startLine) < (best.endLine - best.startLine)) {
        best = s;
      }
    }
  }
  return best;
}

function escapeRegExp(s) {
  return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function posInNode(n, row, col) {
  if (!n) return false;
  if (row < n.startPosition.row || row > n.endPosition.row) return false;
  if (row === n.startPosition.row && col < n.startPosition.column) return false;
  if (row === n.endPosition.row && col >= n.endPosition.column) return false;
  return true;
}

function isCalleePosition(callNode, childComingFrom, leafNode, row, col) {
  const t = callNode.type || '';
  if (t === 'method_invocation') {
    const nameField = callNode.childForFieldName?.('name');
    return posInNode(nameField, row, col);
  }
  if (t === 'jsx_opening_element' || t === 'jsx_self_closing_element') {
    const nameField = callNode.childForFieldName?.('name');
    if (!nameField || !posInNode(nameField, row, col)) return false;
    // For `<UI.Widget />`, ONLY the terminal member `Widget` is the component callee, not `UI`
    if (/(?:member_expression|nested_identifier)/.test(nameField.type || '')) {
      const terminal = nameField.childForFieldName?.('property')
        || nameField.namedChildren?.[nameField.namedChildren.length - 1];
      if (terminal) return posInNode(terminal, row, col);
    }
    return true;
  }
  if (t === 'decorator' || t === 'annotation' || t === 'macro_invocation') {
    const args = callNode.childForFieldName?.('arguments')
      || callNode.namedChildren?.find((c) => /arguments|token_tree/.test(c.type));
    if (args && posInNode(args, row, col)) return false;
    return true;
  }
  // call_expression / call / new_expression / object_creation_expression
  const callee = callNode.childForFieldName?.('function')
    || callNode.childForFieldName?.('constructor')
    || callNode.childForFieldName?.('type')
    || callNode.namedChildren?.[0];
  if (!callee || !posInNode(callee, row, col)) return false;

  // If callee is `obj.method` (member_expression / field_expression / navigation_expression / attribute / selector_expression),
  // ONLY the rightmost member is the invoked function — NOT the receiver `obj` (e.g. `calcVip.bar()`).
  if (/(?:member_expression|field_expression|navigation_expression|attribute|selector_expression|scoped_identifier)/.test(callee.type)) {
    const member = callee.childForFieldName?.('property')
      || callee.childForFieldName?.('field')
      || callee.childForFieldName?.('attribute')
      || callee.childForFieldName?.('name')
      || callee.namedChildren?.[callee.namedChildren.length - 1];
    if (member) return posInNode(member, row, col);
  }
  return true;
}

function isDeclarationName(container, row, col) {
  const t = container.type || '';
  if (t === 'pair') {
    const keyNode = container.childForFieldName?.('key');
    const valNode = container.childForFieldName?.('value');
    if (keyNode && posInNode(keyNode, row, col) && unwrapJsCallable(valNode)) {
      return true;
    }
    return false;
  }
  const nameField = container.childForFieldName?.('name')
    || container.childForFieldName?.('property')
    || container.childForFieldName?.('pattern');
  if (nameField && posInNode(nameField, row, col)) return true;

  // Kotlin / grammars without named `name` field on class/function/object declarations
  if (!nameField && /^(?:function_declaration|class_declaration|object_declaration|constructor_declaration|type_spec)$/.test(t)) {
    const firstId = container.namedChildren?.find((c) => /^(?:identifier|simple_identifier|type_identifier)$/.test(c.type));
    if (firstId && posInNode(firstId, row, col)) return true;
  }
  return false;
}

function isParameterName(paramNode, row, col) {
  const patternOrName = paramNode.childForFieldName?.('pattern') || paramNode.childForFieldName?.('name');
  if (patternOrName) return posInNode(patternOrName, row, col);
  const typeNode = paramNode.childForFieldName?.('type');
  if (typeNode && posInNode(typeNode, row, col)) return false;
  const firstId = paramNode.namedChildren?.find((c) => /^(?:identifier|simple_identifier)$/.test(c.type));
  return Boolean(firstId && posInNode(firstId, row, col));
}

function classifyAstOccurrence(node, row, col) {
  if (!node) return 'ref';
  let cur = node;
  let prev = null;
  let sawCall = false;
  let sawImport = false;
  let sawType = false;
  let crossedInterpolation = false;
  let crossedBodyBoundary = false;
  let depth = 0;

  while (cur && depth < 10) {
    const t = cur.type || '';

    if (COMMENT_NODE_RE.test(t)) return 'ignore';
    if (INTERPOLATION_NODE_RE.test(t)) {
      crossedInterpolation = true;
    } else if (STRING_NODE_RE.test(t) && !crossedInterpolation) {
      return 'ignore';
    }

    if (depth <= 2) {
      if (DEF_CONTAINER_RE.test(t) && isDeclarationName(cur, row, col)) {
        return 'def';
      }
      if (PARAM_CONTAINER_RE.test(t) && isParameterName(cur, row, col)) {
        return 'def';
      }
      if (depth === 1 && PARAM_LIST_RE.test(t) && /^(?:identifier|simple_identifier)$/.test(node.type || '')) {
        return 'def';
      }
    }

    if (!crossedBodyBoundary) {
      if (IMPORT_EXPORT_RE.test(t)) sawImport = true;
      // Only treat `export_statement` as import/export for direct `export default foo;` (NOT `export const x = foo()`)
      if (t === 'export_statement' && depth === 1 && prev === node) {
        sawImport = true;
      }
      if (TYPE_NODE_RE.test(t)) sawType = true;
      if (
        /^(?:call_expression|method_invocation|new_expression|object_creation_expression|call|jsx_opening_element|jsx_self_closing_element|decorator|annotation|macro_invocation)$/.test(t)
        && isCalleePosition(cur, prev, node, row, col)
      ) {
        sawCall = true;
      }
    }

    if (depth > 0 && BODY_BOUNDARY_RE.test(t)) {
      crossedBodyBoundary = true;
    }

    prev = cur;
    cur = cur.parent;
    depth++;
  }

  if (sawImport) return 'import';
  if (sawCall) return 'call';
  if (sawType) return 'type';
  return 'ref';
}

function makeIdentifierRegex(symbolName, flags = '') {
  const escaped = escapeRegExp(symbolName);
  return new RegExp(`(?<![A-Za-z0-9_$])${escaped}(?![A-Za-z0-9_$])`, flags);
}

function fallbackClassifyLine(lineText, symbolName) {
  const stripped = String(lineText || '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(?:^|\s)\/\/.*$/, '')
    .replace(/(^|\s)#.*$/, '$1');
  // Strip quoted strings conservatively so `"foo()"` isn't classified as a call
  const noStrings = stripped.replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '""');
  const wordRe = makeIdentifierRegex(symbolName);
  if (!wordRe.test(noStrings)) return null;
  if (/^\s*(?:import|export|from|use|package)\b/.test(noStrings)) return 'import';
  const defRe = new RegExp(`^\\s*(?:export\\s+)?(?:async\\s+)?(?:function|def|fn|class|interface|struct|type)\\s+${escapeRegExp(symbolName)}(?![A-Za-z0-9_$])`);
  if (defRe.test(noStrings)) return null;
  const escaped = escapeRegExp(symbolName);
  const callRe = new RegExp(`(?:(?<![A-Za-z0-9_$])${escaped}\\s*(?:<[^>()]{1,40}>)?\\s*\\(|<${escaped}(?:\\s|/|>))`);
  if (callRe.test(noStrings)) return 'call';
  return 'ref';
}

/**
 * Uses bundled Tree-sitter WASM grammars to filter out comment/string/definition false positives
 * for candidate symbol occurrences in a file, classify each hit (`call` | `type` | `ref` | `import`),
 * and resolve the enclosing caller function/method name.
 */
export async function classifySymbolHitsInFile(sourceText, absPath, symbolName, hitLines) {
  if (!sourceText || !symbolName || !Array.isArray(hitLines) || hitLines.length === 0) return [];
  // Guard against minified single-line bundles even if one comment line happened to be short
  if (sourceText.length > 4096 && !sourceText.slice(0, 2048).includes('\n')) return [];

  const ext = extname(absPath).toLowerCase();
  const lang = EXT_TO_LANG[ext];
  const wordRe = makeIdentifierRegex(symbolName, 'g');

  const language = lang ? await getLanguage(lang) : null;
  if (!language) {
    const out = [];
    for (const h of hitLines) {
      const kind = fallbackClassifyLine(h.text, symbolName);
      if (!kind) continue;
      out.push({
        line: h.line,
        kind,
        callerName: '',
        callerKind: '',
        callerLine: h.line,
        snippet: compactText(h.text, 120),
      });
    }
    return out;
  }

  const parser = new Parser();
  let tree = null;
  const symbols = [];
  const out = [];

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

    const lines = sourceText.split(/\r?\n/);
    for (const h of hitLines) {
      const lineNum = Number(h.line);
      if (!Number.isFinite(lineNum) || lineNum < 1 || lineNum > lines.length) continue;
      const lineText = lines[lineNum - 1];
      if (lineText.length > 500) continue; // skip minified lines

      wordRe.lastIndex = 0;
      let bestKind = null;
      let bestNode = null;
      let match;
      while ((match = wordRe.exec(lineText)) !== null) {
        const col = match.index;
        const node = tree.rootNode.descendantForPosition({ row: lineNum - 1, column: col });
        const cls = classifyAstOccurrence(node, lineNum - 1, col);
        if (cls === 'ignore' || cls === 'def') continue;
        if (!bestKind || (KIND_PRIORITY[cls] || 0) > (KIND_PRIORITY[bestKind] || 0)) {
          bestKind = cls;
          bestNode = node;
        }
      }
      if (!bestKind) continue;

      const enclosing = findEnclosingSymbolForNode(symbols, lineNum, bestNode);
      out.push({
        line: lineNum,
        kind: bestKind,
        callerName: enclosing ? (enclosing.fullName || enclosing.name) : '',
        callerKind: enclosing ? enclosing.kind : '',
        callerLine: enclosing ? (enclosing.nameLine || enclosing.startLine) : lineNum,
        snippet: compactText(lineText, 120),
      });
    }
  } finally {
    tree?.delete();
    parser.delete();
  }

  return out;
}
