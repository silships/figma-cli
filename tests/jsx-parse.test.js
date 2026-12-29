import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { FigmaClient } from '../src/figma-client.js';
import { detectWrapperSplit } from '../src/lib/cli-core.js';

const c = new FigmaClient();
const root = (jsx) => c.parseRoot(jsx);
const kids = (jsx) => root(`<Frame name="A">${jsx}</Frame>`).children;

describe('render JSX: values', () => {
  it('keeps ">" and "/" inside quoted values', () => {
    const { props, children } = root('<Frame name="A > B" w={300}><Frame name="x/y > z" w={40} /><Text name="a > b" size={12}>ok</Text></Frame>');
    assert.deepEqual(props, { name: 'A > B', w: '300' });
    assert.equal(children[0].name, 'x/y > z');
    assert.equal(children[0].w, '40');
    assert.equal(children[1].content, 'ok');
    assert.equal(children[1].size, '12');
  });

  it('reads bare values, valueless attributes and braced strings', () => {
    assert.deepEqual(c.parseProps('x=48 bg=#fff wrap name={"Card"} label={`T`} r={a ? {b:1} : 2}'),
      { x: '48', bg: '#fff', wrap: 'true', name: 'Card', label: 'T', r: 'a ? {b:1} : 2' });
    assert.equal(kids('<Rect w=10/>')[0].w, '10');
  });
});

describe('render JSX: content', () => {
  it('does not render comments', () => {
    const items = kids('{/* <Text>ghost</Text> */}<!-- <Text>ghost</Text> --><Text>re{/* x */}al</Text>');
    assert.deepEqual(items.map((i) => i.content), ['real']);
  });

  it('keeps "<", placeholders and literal expressions in text', () => {
    assert.equal(kids('<Text>a < b</Text>')[0].content, 'a < b');
    assert.equal(kids('<Text>Hi {name}</Text>')[0].content, 'Hi {name}');
    assert.equal(kids(`<Text>a{' '}{"<b>"}</Text>`)[0].content, 'a <b>');
  });

  it('keeps text after a nested <Text>', () => {
    const [t] = kids('<Text>$18 <Text size={16}>/ bag</Text> now</Text>');
    assert.equal(t.content, '$18 / bag now');
  });

  it('reads an inline span whose value contains ">"', () => {
    assert.equal(c.parseTextRuns('a <span color="#fff" title="x > y">b</span>').text, 'a b');
  });

  it('draws <Line> horizontally, or vertically when only a height is given', () => {
    const [h, v] = kids('<Line w={200} stroke="#f00" /><Line h={40} strokeWidth={2} name="Rule" />');
    assert.deepEqual([h._type, h.name, h.w, h.h, h.bg], ['rect', 'Line', '200', '1', '#f00']);
    assert.deepEqual([v.name, v.w, v.h], ['Rule', '2', '40']);
  });

  it('escapes text that ends in a backslash or quote', async () => {
    const code = await c.parseJSX(`<Frame name="A"><Text>it's C:\\</Text></Frame>`);
    assert.doesNotThrow(() => new Function(`return async () => { ${code} }`));
  });
});

describe('render JSX: what cannot be rendered is an error, not a missing element', () => {
  for (const [what, jsx, message] of [
    ['unknown element', '<Button>Save</Button>', /line 1\).*unknown element <Button>.*<Instance component="Button"/],
    ['text in a frame', 'hello<Text>ok</Text>', /text directly inside <Frame>: "hello"/],
    ['expression', '{items.map(i => i)}', /expressions are not supported/],
    ['inline tag in a frame', '<b>x</b>', /<b> only works inside <Text>/],
    ['unclosed frame', '<Frame name="B"><Text>one</Text>', /<Frame> is never closed/],
    ['unclosed text', '<Text>one', /<Text> is never closed/],
    ['mismatched closing tag', '<Slot></Frame>', /expected <\/Slot>/],
    ['open quote', '<Rect name="x />', /no closing "/],
  ]) it(what, () => assert.throws(() => kids(jsx), message));

  it('names the line', () => {
    assert.throws(() => root('<Frame name="A">\n  <Text>a</Text>\n  <Card />\n</Frame>'), /line 3\).*<Card>/);
  });

  it('several roots point to render-batch', () => {
    assert.throws(() => root('<Frame w={1} /><Frame w={2} />'), /2 root elements.*render-batch/);
  });
});

it('wrapper split returns each child as written', () => {
  const a = '<Frame name="Card 1"><Text>a > b</Text></Frame>', b = '<Frame name="Card 2" w={3} />';
  assert.deepEqual(detectWrapperSplit(`<Frame flex="row" name="x > y">${a}{/* c */} ${b}</Frame>`), { direction: 'row', children: [a, b] });
});
