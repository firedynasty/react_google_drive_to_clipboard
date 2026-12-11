import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import NoteReadingControls, { useNoteReadingPreferences } from './NoteReadingControls';
import DriveNotesFeed from './DriveNotesFeed';

let root, container;
beforeEach(() => {
  localStorage.clear();
  global.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });

test('the navbar State button toggles the shared expand-all preference used by the notes feed', async () => {
  const Harness = () => {
    const preferences = useNoteReadingPreferences();
    return (
      <>
        <NoteReadingControls preferences={preferences} />
        <DriveNotesFeed folder={{ id: 'f', name: 'f' }} path="~/f" files={[]} readingPreferences={preferences} ensureFreshToken={async () => 't'} onRefresh={() => {}} onNavigate={() => {}} />
      </>
    );
  };
  await act(async () => root.render(<Harness />));
  const nav = () => container.querySelector('.note-reading-controls .drive-notes-expand-all');
  const feed = () => container.querySelector('.drive-notes .drive-notes-expand-all');
  expect(nav().textContent).toBe('State: Collapsed');
  expect(nav().getAttribute('aria-pressed')).toBe('false');
  await act(async () => nav().click());
  expect(nav().textContent).toBe('State: Expanded');
  expect(feed().textContent.trim()).toBe('State: Expanded');
  expect(localStorage.getItem('driveTerminal.notesExpanded')).toBe('1');
  await act(async () => feed().click());
  expect(nav().textContent).toBe('State: Collapsed');
});

test('the navbar has a Home button instead of TXT>MD, and it scrolls to the top', async () => {
  const Harness = () => <NoteReadingControls preferences={useNoteReadingPreferences()} />;
  await act(async () => root.render(<Harness />));
  expect(container.querySelector('.txt-md-toggle-btn')).toBeNull();
  expect(container.textContent).not.toContain('TXT>MD');
  const scrollTo = jest.spyOn(window, 'scrollTo').mockImplementation(() => {});
  await act(async () => container.querySelector('.note-home-btn').click());
  expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: 'smooth' });
  scrollTo.mockRestore();
});
