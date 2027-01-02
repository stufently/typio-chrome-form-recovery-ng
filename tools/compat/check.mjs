import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

// Exercise the parser and selector adapter used by Firefox lint.
const fromLinter = createRequire(import.meta.resolve('addons-linter'));
const { load } = fromLinter('cheerio');
for (const xml of [false, true]) {
  const $ = load('<main><b>first</b><b>last</b></main>', { xml });
  assert.equal($('main > b:first').text(), 'first');
  assert.equal($('b').last().parent().is('main'), true);
  assert.equal($('main').children().length, 2);
}
