import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import Tour from './Tour';

function Page() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="tree-terminal-btn">terminal is {open ? 'open' : 'closed'}</button>
      <Tour terminalOpen={open} setTerminalOpen={setOpen} />
    </>
  );
}

let container;
let root;
const wait = () => act(() => { jest.advanceTimersByTime(1000); });
const click = (selector) => act(() => { document.querySelector(selector).click(); });

beforeEach(() => {
  global.IS_REACT_ACT_ENVIRONMENT = true;
  // jsdom has no DOMRect; driver.js uses it to place the spotlight.
  global.DOMRect = class { constructor(x = 0, y = 0, width = 0, height = 0) { Object.assign(this, { x, y, width, height, top: y, left: x, right: x + width, bottom: y + height }); } };
  localStorage.clear();
  jest.useFakeTimers();
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  jest.useRealTimers();
});

test('starts on the first visit, and closing it restores the terminal', () => {
  act(() => root.render(<Page />));
  wait();
  expect(container.textContent).toContain('terminal is open');
  expect(document.querySelector('.driver-popover-title').textContent).toBe('Terminal');
  click('.driver-popover-close-btn');
  wait();
  expect(container.textContent).toContain('terminal is closed');
});

test('stays quiet after being seen until Tour is clicked', () => {
  localStorage.setItem('driveTour.seen', '1');
  act(() => root.render(<Page />));
  wait();
  expect(document.querySelector('.driver-popover')).toBeNull();
  click('.csv-tool-toggle');
  wait();
  expect(document.querySelector('.driver-popover')).not.toBeNull();
});
