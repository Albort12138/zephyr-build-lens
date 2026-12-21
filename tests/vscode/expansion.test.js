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

function view(text, uiLanguage = 'en', objects = [], extra = {}) {
  const source = { path: '/test.c', line: 3 };
  const model = {
    uiLanguage, selection: { file: source.path, macro: { name: 'OUTPUT' } },
    devices: [], objects: {}, build: {}, warnings: [], freshness: {},
    invocations: [{ id: 0, arguments: {}, source, context: { kind: 'expression' },
      generated_objects: objects, expanded: text }],
    expansions: [{ text, declarations: objects, source }], ...extra,
  };
  const page = renderPanel(model, 'test');
  const elements = new Map();
  const events = new Map();
  const context = vm.createContext({
    acquireVsCodeApi: () => ({ postMessage() {} }),
    document: { getElementById(id) {
      if (!elements.has(id)) elements.set(id, {});
      return elements.get(id);
    }, querySelectorAll: () => [], addEventListener(name, fn) { events.set(name, fn); } },
    window: { addEventListener() {} },
  });
  vm.runInContext(page.match(/<script nonce="test">([\s\S]*?)<\/script>/)[1], context);
  const html = elements.get('main').innerHTML;
  const formatted = html.match(/<pre class="expansion-code"[^>]*>([\s\S]*?)<\/pre>/)?.[1].replace(/<\/?span\b[^>]*>/g, '');
  return { page, html, formatted, model: context, elements, click(button) {
    events.get('click')({ target: { closest: selector => selector === 'button' ? button : null } });
  } };
}

test('Details indents functions and nested initializers while Full expansion stays verbatim', () => {
  const { page, formatted, model, click, elements } = view(raw, 'en', ['cfg']);
  assert.equal(formatted, expected);
  const attrs = { 'aria-pressed': 'false', 'aria-controls': 'expansion-0' };
  const button = { dataset: { rawCall: '0' }, getAttribute: name => attrs[name],
    setAttribute: (name, value) => { attrs[name] = value; } };
  click(button);
  assert.equal(elements.get('expansion-0').textContent, raw);
  click(button);
  assert.equal(elements.get('expansion-0').innerHTML.replace(/<\/?span\b[^>]*>/g, ''), expected);
  assert.equal(attrs['aria-pressed'], 'false');
  assert.ok(page.includes('<summary>Full expansion</summary><pre>' + raw + '</pre>'));
  assert.equal(vm.runInContext('M.invocations[0].expanded', model), raw);
});

test('expression output stays open, localized and escaped in both views', () => {
  const { page, html, formatted } = view('check ( "</script> & ;,{}" ) ;', 'zh-cn');
  assert.ok(html.includes('当前源码展开') && html.includes('完整展开'));
  assert.equal(formatted, 'check(&quot;&lt;/script&gt; &amp; ;,{}&quot;);');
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

test('the reader pairs only fields from this call and the selected device', () => {
  const devices = ['/a', '/b'].map((id, i) => ({
    id, node: { path: id }, symbol: 'dev' + i, state: 'instantiated', objects: ['dev' + i, 'cfg' + i],
  }));
  const objects = {};
  for (const [i, device] of devices.entries()) {
    objects[device.symbol] = { symbol: device.symbol, value: { fields: { config: { ref: 'cfg' + i } } } };
    objects['cfg' + i] = { symbol: 'cfg' + i, value: { kind: 'struct', fields: {
      mask: { kind: 'scalar', type: 'uint64_t', value_hex: i ? '0xfedcba9876543210' : '0x01' },
    } } };
  }
  const call = { source: { path: '/driver.c', line: 12 }, arguments: { n: '5' }, expanded: 'a ;',
    context: { kind: 'expression' }, devices: ['/a', '/b'], generated_objects: ['cfg0', 'cfg1'] };
  const panel = view(call.expanded, 'en', [], { devices, objects, invocations: [call] });
  assert.equal(panel.elements.get('subject').textContent, 'OUTPUT(5)');
  assert.ok(panel.html.indexOf('class="expansion-code"') < panel.html.indexOf('class="saved-heading"'));
  assert.match(panel.html, /<code>cfg0<\/code>[\s\S]*<td>0x01<\/td>/);
  panel.click({ dataset: { node: '/b' } });
  const second = panel.elements.get('main').innerHTML;
  assert.match(second, /<code>cfg1<\/code>[\s\S]*<td>0xfedcba9876543210<\/td>/);
  assert.doesNotMatch(second, /cfg0/);
  const partial = view(call.expanded, 'en', [], { devices, objects,
    invocations: [{ ...call, generated_objects: ['cfg1'] }] });
  assert.doesNotMatch(partial.html, /class="saved-heading"/);
});

test('an unresolved initializer keeps its actual location without borrowing a value', () => {
  const call = { source: { path: '/driver.c', line: 4 }, expanded: '1', arguments: {},
    generated_objects: [], context: { kind: 'initializer', object: 'cfg', field: ['modes', 'mask'] } };
  const result = view('1', 'en', [], { invocations: [call] });
  assert.match(result.html, /cfg\.modes\.mask/);
  assert.match(result.html, /No confirmed ELF field/);
  assert.doesNotMatch(result.html, /class="saved-heading"/);
});

test('the overview includes invocations without a device and returns to the selected node', () => {
  const device = { id: '/sensor', node: { path: '/sensor' }, objects: [] };
  const call = { source: { path: '/driver.c', line: 8 }, arguments: { n: '0' },
    expanded: 'a ;', devices: ['/sensor'] };
  const panel = view('', 'en', [], { devices: [device], invocations: [
    call, { ...call, arguments: { n: '1' }, expanded: 'b ;', devices: [] },
  ] });
  assert.ok(panel.page.includes('data-overview>All macro invocations</button>'));
  assert.equal(panel.elements.get('subject').textContent, 'OUTPUT(0)');
  panel.click({ dataset: { overview: '' } });
  assert.match(panel.elements.get('main').innerHTML, /OUTPUT\(0\)[\s\S]*OUTPUT\(1\)/);
  panel.click({ dataset: { node: '/sensor' } });
  assert.equal(panel.elements.get('subject').textContent, 'OUTPUT(0)');
  assert.doesNotMatch(panel.elements.get('main').innerHTML, /OUTPUT\(1\)/);
});
