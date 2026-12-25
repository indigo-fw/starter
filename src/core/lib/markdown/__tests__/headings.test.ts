import { linkHeadings } from '../headings';
import { expect, it } from 'vitest';

it('lists second-level headings with unique addresses and leaves the rest alone', () => {
  const { html, headings } = linkHeadings(
    '<h2>Über &amp; <em>mehr</em>?</h2><h3>No</h3><h2>Same</h2><h2>Same</h2><h2> </h2>'
  );
  expect(headings).toEqual([
    { id: 'user-content-über--mehr', text: 'Über & mehr?' },
    { id: 'user-content-same', text: 'Same' },
    { id: 'user-content-same-1', text: 'Same' },
  ]);
  expect(html).toBe(
    '<h2 id="user-content-über--mehr">Über &amp; <em>mehr</em>?</h2><h3>No</h3>' +
      '<h2 id="user-content-same">Same</h2><h2 id="user-content-same-1">Same</h2><h2> </h2>'
  );
});

it('never lets a heading write its own attributes', () => {
  expect(linkHeadings('<h2>&quot; onclick=&quot;x</h2>').html).toContain(
    'id="user-content--onclickx"'
  );
});
