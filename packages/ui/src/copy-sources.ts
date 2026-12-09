import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';

import ts from 'typescript';

/**
 * Where people-facing text lives: UI code, the api's and console's error messages, email
 * templates and (as later tasks add them) chat and message templates. Tests and fixtures are left
 * out, since they hold the bad copy the checks must catch.
 */
export const COPY_ROOTS = [
  // The whole web app: pages, layouts, the console and storefront components, lib.
  'apps/web',
  'apps/api/src',
  'apps/worker/src',
  'packages/emails/src',
  'packages/integrations/src',
  'packages/ui/src',
  'packages/domain/src',
  'packages/config/src',
] as const;

const SOURCE = /\.(ts|tsx)$/;
const TEMPLATE = /\.(md|txt)$/;
const LEFT_OUT =
  /(\.test\.tsx?|\.d\.ts)$|(^|\/)(test-fixtures|__fixtures__|node_modules|\.next|e2e|scripts|test-results)(\/|$)|(^|\/)playwright\.config\.ts$/;
/** The guardrail's own rules, which name the banned phrases. */
const RULE_FILES = new Set(['packages/ui/src/copy.ts']);

export interface CopyString {
  file: string;
  line: number;
  text: string;
}

/** The text in a template expression, with each substitution shown as a slot. */
function templateText(node: ts.TemplateExpression): string {
  return node.head.text + node.templateSpans.map((span) => `{{x}}${span.literal.text}`).join('');
}

/** A JSX element's text as rendered, nested elements included, expressions as slots. */
function jsxText(node: ts.JsxElement | ts.JsxFragment): string {
  return node.children
    .map((child) => {
      if (ts.isJsxText(child)) return child.text;
      if (ts.isJsxElement(child) || ts.isJsxFragment(child)) return jsxText(child);
      if (ts.isJsxExpression(child) && child.expression) {
        const e = child.expression;
        if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return e.text;
        return '{{x}}';
      }
      return '';
    })
    .join('');
}

/**
 * Every string a TypeScript file could show: string and template literals, and the text of each
 * JSX element. Tagged templates (SQL) are skipped, and so are comments.
 */
export function stringsInSource(file: string, source: string): CopyString[] {
  const sourceFile = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const found: CopyString[] = [];
  const add = (node: ts.Node, text: string) => {
    if (text.trim() === '') return;
    const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    found.push({ file, line: line + 1, text });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isTaggedTemplateExpression(node)) return;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) add(node, node.text);
    else if (ts.isTemplateExpression(node)) add(node, templateText(node));
    else if (ts.isJsxElement(node) || ts.isJsxFragment(node)) add(node, jsxText(node));
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

/** Folders never read: dependencies, builds, browser tests and their output. */
const SKIPPED_DIRS = new Set(['node_modules', '.next', 'e2e', 'test-results', 'scripts']);

async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) files.push(...(await filesUnder(path)));
    } else files.push(path);
  }
  return files;
}

/** Every people-facing string in the repository at `root`. */
export async function collectCopy(root: string): Promise<CopyString[]> {
  const found: CopyString[] = [];
  for (const dir of COPY_ROOTS) {
    for (const path of await filesUnder(join(root, dir))) {
      const file = relative(root, path);
      if (LEFT_OUT.test(file) || RULE_FILES.has(file)) continue;
      if (SOURCE.test(file)) {
        found.push(...stringsInSource(file, await readFile(path, 'utf8')));
      } else if (TEMPLATE.test(file) && !/README\.md$/i.test(file)) {
        found.push({ file, line: 1, text: await readFile(path, 'utf8') });
      }
    }
  }
  return found;
}
