import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import ts from 'typescript';

/**
 * The compiler keeps another account's text out of the readers in markers.ts, and raw bodies out of
 * the queue rules and line parsers. What it cannot see is code that searches a body by hand, so this
 * finds that.
 *
 * It follows `.body` through parentheses, casts, `??`, string methods, local variables and
 * destructuring, and any parameter named `body`. It does not follow a body into a function that
 * calls it something else, or through a data structure, so it finds the usual ways to write such
 * a check and not every way.
 *
 * Holds the decision in docs/adr/20261221-only-the-loops-account-speaks-for-the-loop.md.
 */
interface BodySearch { line: number; code: string; within: string }

const SEARCHES = new Set(['includes', 'startsWith', 'endsWith', 'indexOf', 'lastIndexOf', 'search', 'match', 'matchAll']);
/** String and array methods whose result still holds the body's text. */
const KEEPS = new Set(['toLowerCase', 'toUpperCase', 'trim', 'trimStart', 'trimEnd', 'slice', 'substring', 'split', 'replace', 'replaceAll', 'normalize', 'filter', 'at', 'concat']);

const isFunction = (n: ts.Node): boolean => ts.isFunctionLike(n);

function bodySearches(source: string): BodySearch[] {
  const file = ts.createSourceFile('source.ts', source, ts.ScriptTarget.Latest, true);
  const bodies = new Map<ts.Node, Set<string>>();
  const scopeOf = (n: ts.Node): ts.Node => { let s = n.parent; while (s && !isFunction(s) && !ts.isSourceFile(s)) s = s.parent; return s ?? file; };
  const add = (scope: ts.Node, id: string): boolean => {
    const known = bodies.get(scope) ?? new Set();
    bodies.set(scope, known);
    if (known.has(id)) return false;
    known.add(id);
    return true;
  };
  const named = (id: ts.Identifier): boolean => {
    for (let s: ts.Node = scopeOf(id); ; s = scopeOf(s)) {
      if (bodies.get(s)?.has(id.text)) return true;
      if (ts.isSourceFile(s)) return false;
    }
  };
  const isBody = (n: ts.Node | undefined): boolean => {
    if (!n) return false;
    if (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isNonNullExpression(n) || ts.isSatisfiesExpression(n) || ts.isSpreadElement(n)) return isBody(n.expression);
    if (ts.isBinaryExpression(n)) return isBody(n.left) || isBody(n.right);
    if (ts.isConditionalExpression(n)) return isBody(n.whenTrue) || isBody(n.whenFalse);
    if (ts.isTemplateExpression(n)) return n.templateSpans.some((s) => isBody(s.expression));
    if (ts.isIdentifier(n)) return named(n);
    if (ts.isPropertyAccessExpression(n)) return n.name.text === 'body';
    if (ts.isElementAccessExpression(n)) return (ts.isStringLiteralLike(n.argumentExpression) && n.argumentExpression.text === 'body') || isBody(n.expression);
    if (ts.isCallExpression(n)) {
      if (ts.isIdentifier(n.expression) && n.expression.text === 'String') return isBody(n.arguments[0]);
      return ts.isPropertyAccessExpression(n.expression) && KEEPS.has(n.expression.name.text) && isBody(n.expression.expression);
    }
    return false;
  };
  const bind = (target: ts.BindingName, value: boolean, scope: ts.Node): boolean => {
    if (ts.isIdentifier(target)) return value && add(scope, target.text);
    let changed = false;
    for (const e of target.elements) {
      if (!ts.isBindingElement(e)) continue;
      const key = e.propertyName ?? e.name;
      const fromBody = ts.isObjectBindingPattern(target) && ts.isIdentifier(key) && key.text === 'body';
      changed = bind(e.name, fromBody, scope) || changed;
    }
    return changed;
  };
  // Until nothing new is learned: a variable may be declared from one learned later in the file.
  for (let changed = true; changed;) {
    changed = false;
    const learn = (n: ts.Node): void => {
      if (ts.isVariableDeclaration(n)) {
        const list = n.parent.parent;
        changed = bind(n.name, ts.isForOfStatement(list) ? isBody(list.expression) : isBody(n.initializer), scopeOf(n)) || changed;
      } else if (ts.isParameter(n)) {
        changed = bind(n.name, ts.isIdentifier(n.name) && n.name.text === 'body', n.parent) || changed;
      } else if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(n.left) && isBody(n.right)) {
        changed = add(scopeOf(n), n.left.text) || changed;
      } else if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && isBody(n.expression.expression)) {
        // `body.split('\n').some((line) => …)`: each line is still the body's text.
        for (const callback of n.arguments) {
          if (!ts.isArrowFunction(callback) && !ts.isFunctionExpression(callback)) continue;
          const first = callback.parameters[0];
          if (first && !SEARCHES.has(n.expression.name.text)) changed = bind(first.name, true, callback) || changed;
        }
      }
      ts.forEachChild(n, learn);
    };
    learn(file);
  }
  const found: BodySearch[] = [];
  const look = (n: ts.Node, within: string): void => {
    const here = (ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isVariableDeclaration(n)) && n.name && ts.isIdentifier(n.name)
      && (!ts.isVariableDeclaration(n) || (n.initializer !== undefined && isFunction(n.initializer))) ? n.name.text : within;
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const method = n.expression.name.text;
      if ((SEARCHES.has(method) && isBody(n.expression.expression)) || ((method === 'test' || method === 'exec') && isBody(n.arguments[0]))) {
        found.push({ line: file.getLineAndCharacterOfPosition(n.getStart()).line + 1, code: n.getText(), within: here });
      }
    }
    ts.forEachChild(n, (c) => look(c, here));
  };
  look(file, '');
  return found;
}

const SRC = join(import.meta.dirname, '..', '..', 'src');
const FILES = ['loop', 'loop/stages', 'console'].flatMap((dir) => readdirSync(join(SRC, dir))
  .filter((f) => f.endsWith('.ts') && !/\.test\.ts$|testkit\.ts$/.test(f)).map((f) => `${dir}/${f}`)).filter((f) => f !== 'loop/markers.ts');

/** The functions that may search a body, each with why no marker decides anything there. */
const ALLOWED: Record<string, string> = {
  'loop/default-queue-rules.ts dependsOn': 'reads `Depends on:` lines from a ticket\'s body, whoever wrote it; ADR 20261221 lists that as open',
  'loop/review-comment.ts reviewSummary': 'finds the fold the loop put around a review summary, to show it or hand it on; its callers pass checked text',
  'loop/stages/shape.ts draftOf': 'cuts the header and the appended review off a proposal, to hand its draft on; its caller passes checked text',
  'loop/stages/close.ts proseEvidence': 'picks the lines of a checked assessment to quote, not to decide by',
  'console/commands.ts assessmentGrantsTicket': 'reads the verdict in a checked assessment; its caller passes checked text',
};

describe('every marker check goes through markers.ts', () => {
  it('no other function in the loop or the console searches a body', () => {
    assert.ok(FILES.length > 30, 'the source tree was found');
    const found = FILES.flatMap((f) => bodySearches(readFileSync(join(SRC, f), 'utf8')).map((s) => ({ site: `${f} ${s.within}`, at: `${f}:${s.line}: ${s.code}` })));
    assert.deepEqual(found.filter((s) => !(s.site in ALLOWED)).map((s) => s.at), [],
      'use the readers in markers.ts on text from loopTexts: anyone who can comment can write a marker, and the loop\'s own account can repeat one');
    assert.deepEqual(Object.keys(ALLOWED).filter((site) => !found.some((s) => s.site === site)), [], 'an allowance nothing uses is removed');
  });

  it('no other file hands a queue rule a body, names the loop\'s account or casts text to a checked type', () => {
    const naming = new Set(['loop/github.ts', 'console/snapshot.ts', 'console/file-store.ts']);
    const found = FILES.flatMap((f) => readFileSync(join(SRC, f), 'utf8').split('\n').map((line, i) => ({ at: `${f}:${i + 1}: ${line.trim()}`, line, f })))
      .filter(({ line, f }) => /\.(?:isClaim|readShapeFingerprint)\(/.test(line)
        || (/\bloopAccountNamed\(/.test(line) && !naming.has(f))
        || /\bas (?:unknown as )?(?:LoopText|LoopWords|LoopComment|LoopAccount)\b/.test(line));
    assert.deepEqual(found.map((s) => s.at), []);
  });

  describe('the search it makes', () => {
    const caught: Record<string, string> = {
      includes: 'x.body.includes(M)', 'a missing body': "(c.body ?? '').startsWith(M)", 'optional chaining': 'c?.body?.indexOf(M)', 'a quoted key': "c['body'].includes(M)",
      match: 'c.body.match(RE)', matchAll: '[...c.body.matchAll(RE)]', search: 'c.body.search(RE)', test: 'RE.test(c.body)', exec: '/x/.exec(String(c.body))',
      'a destructured parameter': 'list.filter(({ body }) => body.includes(M))', 'a renamed one': 'const { body: text } = c; RE.test(text);',
      'a variable': 'const t = c.body.toLowerCase(); t.includes(M);', 'a later assignment': 'let t; t = c.body; RE.exec(t);',
      'a parameter named body': 'function f(body: string) { return body.includes(M); }', 'its lines': "for (const l of c.body.split('\\n')) RE.test(l);",
      'its lines in a callback': "c.body.split('\\n').some((l) => l.includes(M))", 'inside a template': 'RE.test(`${c.body} `)',
    };
    for (const [what, code] of Object.entries(caught)) it(`finds ${what}`, () => { assert.equal(bodySearches(code).length, 1, code); });

    it('does not find a body passed on under another name, which is why this guard is partial', () => {
      assert.equal(bodySearches('const has = (text) => text.includes(M); has(c.body);').length, 0);
      assert.equal(bodySearches('const texts = cs.map((c) => c.body); texts[0].includes(M);').length, 0);
    });
  });
});
