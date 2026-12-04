import { createHash } from 'node:crypto';
import { extname } from 'node:path';
import { createHighlighterCore, type HighlighterCore, type LanguageRegistration, type ThemedToken } from 'shiki/core';
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript';
import themeLight from '@shikijs/themes/github-light-default';
import themeDark from '@shikijs/themes/github-dark-default';

import langJava from '@shikijs/langs/java';
import langKotlin from '@shikijs/langs/kotlin';
import langJs from '@shikijs/langs/javascript';
import langJsx from '@shikijs/langs/jsx';
import langTs from '@shikijs/langs/typescript';
import langTsx from '@shikijs/langs/tsx';
import langVue from '@shikijs/langs/vue';
import langPython from '@shikijs/langs/python';
import langGo from '@shikijs/langs/go';
import langRust from '@shikijs/langs/rust';
import langHtml from '@shikijs/langs/html';
import langCss from '@shikijs/langs/css';
import langScss from '@shikijs/langs/scss';
import langJson from '@shikijs/langs/json';
import langYaml from '@shikijs/langs/yaml';
import langSql from '@shikijs/langs/sql';
import langBash from '@shikijs/langs/bash';
import langMd from '@shikijs/langs/markdown';
import langXml from '@shikijs/langs/xml';
import type { DiffHunk } from '../shared/types.ts';

type ShikiLangId =
  | 'java'
  | 'kotlin'
  | 'javascript'
  | 'jsx'
  | 'typescript'
  | 'tsx'
  | 'vue'
  | 'python'
  | 'go'
  | 'rust'
  | 'html'
  | 'css'
  | 'scss'
  | 'json'
  | 'yaml'
  | 'sql'
  | 'bash'
  | 'markdown'
  | 'xml';

const EXT_TO_SHIKI_LANG: Record<string, ShikiLangId> = {
  '.java': 'java',
  '.kt': 'kotlin',
  '.kts': 'kotlin',
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.jsx': 'jsx',
  '.ts': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.tsx': 'tsx',
  '.vue': 'vue',
  '.py': 'python',
  '.go': 'go',
  '.rs': 'rust',
  '.html': 'html',
  '.htm': 'html',
  '.css': 'css',
  '.scss': 'scss',
  '.less': 'css',
  '.json': 'json',
  '.jsonc': 'json',
  '.yml': 'yaml',
  '.yaml': 'yaml',
  '.sql': 'sql',
  '.sh': 'bash',
  '.zsh': 'bash',
  '.bash': 'bash',
  '.md': 'markdown',
  '.xml': 'xml',
  '.svg': 'xml',
  '.gradle': 'java',
};

const LANG_MODULES: Record<ShikiLangId, LanguageRegistration[]> = {
  java: langJava,
  kotlin: langKotlin,
  javascript: langJs,
  jsx: langJsx,
  typescript: langTs,
  tsx: langTsx,
  vue: langVue,
  python: langPython,
  go: langGo,
  rust: langRust,
  html: langHtml,
  css: langCss,
  scss: langScss,
  json: langJson,
  yaml: langYaml,
  sql: langSql,
  bash: langBash,
  markdown: langMd,
  xml: langXml,
};

let hlPromise: Promise<HighlighterCore> | null = null;
const loadedLangs = new Set<ShikiLangId>();
const loadingLangs = new Map<ShikiLangId, Promise<void>>();
const hunkHtmlCache = new Map<string, string[]>(); // sha1 -> string[]

async function getHighlighterForLang(lang: ShikiLangId): Promise<HighlighterCore | null> {
  if (!hlPromise) {
    hlPromise = createHighlighterCore({
      themes: [themeLight, themeDark],
      langs: [],
      engine: createJavaScriptRegexEngine({ forgiving: true }),
    }).catch((err) => {
      hlPromise = null;
      throw err;
    });
  }
  const hl = await hlPromise;
  if (!loadedLangs.has(lang)) {
    const mod = LANG_MODULES[lang];
    if (!mod) return null;
    let pending = loadingLangs.get(lang);
    if (!pending) {
      pending = Promise.resolve(hl.loadLanguage(mod))
        .then(() => {
          loadedLangs.add(lang);
        })
        .finally(() => {
          loadingLangs.delete(lang);
        });
      loadingLangs.set(lang, pending);
    }
    await pending;
  }
  return hl;
}

const HTML_ESC_MAP: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

function escHtml(str: unknown): string {
  return String(str ?? '').replace(/[&<>"']/g, (c) => HTML_ESC_MAP[c] || c);
}

const SAFE_CSS_COLOR_RE = /^[#A-Za-z0-9(),.%\s-]+$/;
const SAFE_FONT_STYLE_RE = /^(?:italic|normal|oblique)$/;

function sanitizeCssVal(val: unknown, re: RegExp): string {
  const s = String(val || '').trim();
  return re.test(s) ? s : '';
}

function tokensToHtml(lineTokens: ThemedToken[]): string {
  if (!lineTokens || lineTokens.length === 0) return '';
  let out = '';
  for (const tok of lineTokens) {
    const content = escHtml(tok.content);
    if (!tok.content || !tok.content.trim()) {
      out += content;
      continue;
    }
    const style = tok.htmlStyle;
    if (style && typeof style === 'object' && (style['--shiki-light'] || style['--shiki-dark'])) {
      const l = sanitizeCssVal(style['--shiki-light'], SAFE_CSS_COLOR_RE);
      const d = sanitizeCssVal(style['--shiki-dark'], SAFE_CSS_COLOR_RE);
      const fsRaw = sanitizeCssVal(style['font-style'], SAFE_FONT_STYLE_RE);
      const fs = fsRaw ? `;font-style:${fsRaw}` : '';
      if (l || d || fs) {
        out += `<span style="--sl:${l};--sd:${d}${fs}">${content}</span>`;
      } else {
        out += content;
      }
    } else {
      out += content;
    }
  }
  return out;
}

export function resolveShikiLang(filePath: string): ShikiLangId | null {
  const ext = extname(String(filePath || '')).toLowerCase();
  return EXT_TO_SHIKI_LANG[ext] || null;
}

function highlightBlock(hl: HighlighterCore, lang: ShikiLangId, texts: string[]): string[] | null {
  const code = texts.join('\n');
  if (code.length > 200_000) return null;
  const cacheKey = createHash('sha1').update(`${lang}\0${code}`).digest('hex');
  let htmlLines = hunkHtmlCache.get(cacheKey);
  if (!htmlLines) {
    try {
      const res = hl.codeToTokens(code, {
        lang,
        themes: { light: 'github-light-default', dark: 'github-dark-default' },
        defaultColor: false,
      });
      htmlLines = res.tokens.map(tokensToHtml);
      hunkHtmlCache.set(cacheKey, htmlLines);
      if (hunkHtmlCache.size > 600) {
        const oldest = hunkHtmlCache.keys().next().value;
        if (oldest !== undefined) hunkHtmlCache.delete(oldest);
      }
    } catch {
      return null;
    }
  }
  return htmlLines;
}

/**
 * Attaches dual-theme Shiki syntax-highlighted `html` to every line in `hunks`.
 * Highlights old (ctx+del) and new (ctx+add) sides separately when both exist so
 * multi-line comments/template strings in deleted lines never bleed into added lines.
 */
export async function highlightHunks(hunks: DiffHunk[], filePath: string): Promise<DiffHunk[]> {
  if (!Array.isArray(hunks) || hunks.length === 0) return hunks || [];
  const lang = resolveShikiLang(filePath);
  if (!lang) return hunks;

  let hl: HighlighterCore | null;
  try {
    hl = await getHighlighterForLang(lang);
    if (!hl) return hunks;
  } catch (err) {
    console.warn('[highlighter] init failed:', err instanceof Error ? err.message : err);
    return hunks;
  }

  return hunks.map((h) => {
    const lines = Array.isArray(h.lines) ? h.lines : [];
    if (lines.length === 0) return h;

    const hasAdd = lines.some((l) => l.type === 'add');
    const hasDel = lines.some((l) => l.type === 'del');

    if (hasAdd && hasDel) {
      const oldIdx: number[] = [];
      const oldTexts: string[] = [];
      const newIdx: number[] = [];
      const newTexts: string[] = [];
      for (let i = 0; i < lines.length; i++) {
        const l = lines[i];
        const t = l.text ?? '';
        if (l.type !== 'add') {
          oldIdx.push(i);
          oldTexts.push(t);
        }
        if (l.type !== 'del') {
          newIdx.push(i);
          newTexts.push(t);
        }
      }
      const oldHtml = highlightBlock(hl, lang, oldTexts);
      const newHtml = highlightBlock(hl, lang, newTexts);
      if (!oldHtml && !newHtml) return h;

      const byLine: Array<string | undefined> = new Array(lines.length);
      if (oldHtml) {
        for (let k = 0; k < oldIdx.length; k++) {
          if (lines[oldIdx[k]].type === 'del') byLine[oldIdx[k]] = oldHtml[k];
        }
      }
      if (newHtml) {
        for (let k = 0; k < newIdx.length; k++) {
          byLine[newIdx[k]] = newHtml[k];
        }
      }
      return {
        ...h,
        lines: lines.map((l, idx) => ({
          ...l,
          html: byLine[idx] !== undefined ? byLine[idx] : escHtml(l.text),
        })),
      };
    }

    const htmlLines = highlightBlock(hl, lang, lines.map((l) => l.text ?? ''));
    if (!htmlLines) return h;

    return {
      ...h,
      lines: lines.map((l, idx) => ({
        ...l,
        html: htmlLines[idx] !== undefined ? htmlLines[idx] : escHtml(l.text),
      })),
    };
  });
}
