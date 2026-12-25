import { FaqSection } from '../landing/FaqSection';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';

it('renders closed, independent disclosure groups with crawlable answers before hydration', () => {
  const items = [
    { question: 'First?', answer: 'First answer' },
    {
      question: 'Second?',
      answer: <a href="https://example.test/detail">Details</a>,
    },
  ];
  const html = renderToStaticMarkup(
    <>
      <FaqSection title="Questions" items={items} />
      <FaqSection items={items} />
    </>
  );
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const groups = Array.from(doc.querySelectorAll('details:not([open])'), (el) =>
    el.getAttribute('name')
  );
  expect(groups).toHaveLength(4);
  expect(groups[0]).toBeTruthy();
  expect(groups[0]).toEqual(groups[1]);
  expect(groups[0]).not.toEqual(groups[2]);
  expect(doc.querySelector('summary')?.textContent).toBe('First?');
  expect(doc.querySelector('details a')?.getAttribute('href')).toBe(
    'https://example.test/detail'
  );
  expect(doc.querySelectorAll('h2')).toHaveLength(1);
});
