// SPDX-FileCopyrightText: Copyright (c) 2026 Albort Xue <albort.yao.xue@gmail.com>
// SPDX-License-Identifier: Apache-2.0

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { renderPanel } = require('../../extensions/vscode/src/render');

const { formatExpansion } = require('../../extensions/vscode/src/expansion');

const raw = 'static int init ( void ) { return 0 ; } static const struct config cfg = { . voltage = 100 , . modes = ( const int [ ] ) { 1 , 2 } , . init = init } ;';
const expected = `static int init(void)
{
    return 0;
}

static const struct config cfg = {
    .voltage = 100,
    .modes = (const int[]) {
        1,
        2
    },
    .init = init
};`;

function view(text, uiLanguage = 'en', objects = []) {
  const source = { path: '/test.c', line: 3 };
  const model = {
    uiLanguage, selection: { file: source.path, macro: { name: 'OUTPUT' } },
    devices: [], objects: {}, build: {}, warnings: [], freshness: {},
    invocations: [{ id: 0, arguments: {}, source, context: { kind: 'expression' },
      generated_objects: objects, expanded: text }],
    expansions: [{ text, declarations: objects, source }],
  };
  const page = renderPanel(model, 'test');
  const elements = new Map();
  const context = vm.createContext({
    acquireVsCodeApi: () => ({ postMessage() {} }),
    document: { getElementById(id) {
      if (!elements.has(id)) elements.set(id, {});
      return elements.get(id);
    }, querySelectorAll: () => [], addEventListener() {} },
    window: { addEventListener() {} },
  });
  vm.runInContext(page.match(/<script nonce="test">([\s\S]*?)<\/script>/)[1], context);
  return { page, html: elements.get('main').innerHTML, model: context };
}

test('Details indents functions and nested initializers while Full expansion stays verbatim', () => {
  const { page, html, model } = view(raw, 'en', ['cfg']);
  assert.ok(html.includes('<details><summary>Current-source compiler expansion</summary><pre>' + expected + '</pre>'), html);
  assert.ok(page.includes('<summary>Full expansion</summary><pre>' + raw + '</pre>'));
  assert.equal(vm.runInContext('M.invocations[0].expanded', model), raw);
});

test('expression output stays open, localized and escaped in both views', () => {
  const { page, html } = view('check ( "</script> & ;,{}" ) ;', 'zh-cn');
  assert.ok(html.includes('<details open><summary>当前源码的编译器展开</summary><pre>check(&quot;&lt;/script&gt; &amp; ;,{}&quot;);</pre>'), html);
  assert.ok(page.includes('<summary>完整展开</summary><pre>check ( &quot;&lt;/script&gt; &amp; ;,{}&quot; ) ;</pre>'));
});

test('loop separators, call arguments, literals and operators keep their token boundaries', () => {
  const args = String.raw`u8"a  \" ; { , }" | ';' | L'\''`.split(' | ');
  const input = 'for ( int i = 0 ; i < n ; ++ i ) { emit ( ' + args.join(' , ') + ' , a [ i ] , x + + y , 1e-4 ) ; }';
  assert.equal(formatExpansion(input),
    'for (int i = 0; i < n; ++ i) {\n    emit(' + args.join(', ') +
    ', a[i], x + + y, 1e-4);\n}');
  assert.equal(formatExpansion('a / * p + ( x - - y )'), 'a / * p + (x - - y)');
  assert.equal(formatExpansion('int v = - 1 ;'), 'int v = -1;');
  assert.equal(formatExpansion('sizeof ( struct device )'), 'sizeof(struct device)');
  assert.equal(formatExpansion('void f ( const struct device * dev ) ;'), 'void f(const struct device *dev);');
  assert.equal(formatExpansion('p -> entry . mask << 4'), 'p->entry.mask << 4');
  assert.equal(formatExpansion('f ( a , g ( b , c ) )'), 'f(a, g(b, c))');
});

test('empty, malformed, deeply nested or oversized fragments fall back to the exact input', () => {
  for (const raw of ['', 'f ( x ;', 'x [ y )', 'a ; }', 'f ( "unfinished ; )',
    '( '.repeat(65) + 'x' + ' )'.repeat(65), 'x ; '.repeat(270000)]) {
    assert.equal(formatExpansion(raw), raw);
  }
});

test('short expressions and function arguments stay compact across nested initializers', () => {
  assert.equal(formatExpansion('static int x [ ] = { fn ( 1 , 2 ) , 3 } ;'),
    'static int x[] = {\n    fn(1, 2),\n    3\n};');
  assert.equal(formatExpansion('_Static_assert ( 1 , "a, b" ) ;'), '_Static_assert(1, "a, b");');
  assert.equal(formatExpansion('int x ; int y ;'), 'int x;\n\nint y;');
});
