import React, { useCallback, useEffect, useRef } from 'react';
import { driver } from 'driver.js';
import 'driver.js/dist/driver.css';

const SEEN_KEY = 'driveTour.seen';

const step = (element, title, description) => ({ element, popover: { title, description } });

const STEPS = [
  step('.tree-terminal-btn', 'Terminal', 'Opens and closes a shell for your Drive.'),
  step('.term-input-row', 'Command line', 'Type <code>ls</code> to list a folder, <code>cd name</code> to enter it, or <code>help</code> for everything else.'),
  step(
    () => document.querySelector('.drive-explorer') || document.querySelector('.term-explorer-toggle'),
    'Explorer',
    'Browse folders by clicking. Clicking a file opens it in Google Drive.',
  ),
  step('.term-notes-toggle', 'Folder notes', 'Shows previews of the notes in the current folder. You can also type <code>gdwatch</code>.'),
  step('.csv-tool-toggle', 'CSV → Sheets', 'Paste comma-delimited text, press <b>Copy for Sheets</b>, then paste into a cell in Google Sheets.'),
];

export default function Tour({ terminalOpen, setTerminalOpen }) {
  const tour = useRef(null);
  const timer = useRef(null);
  const wasOpen = useRef(terminalOpen);
  const isOpen = useRef(terminalOpen);
  isOpen.current = terminalOpen;

  const start = useCallback(() => {
    clearTimeout(timer.current);
    wasOpen.current = isOpen.current;
    setTerminalOpen(true);
    // Wait for the terminal to be on screen before measuring it.
    timer.current = setTimeout(() => {
      try { localStorage.setItem(SEEN_KEY, '1'); } catch { /* storage unavailable */ }
      tour.current = driver({
        steps: STEPS,
        showProgress: true,
        disableActiveInteraction: true,
        doneBtnText: 'Done',
        onDestroyed: () => setTerminalOpen(wasOpen.current),
      });
      tour.current.drive();
    }, 100);
  }, [setTerminalOpen]);

  useEffect(() => {
    let seen = true;
    try { seen = localStorage.getItem(SEEN_KEY) === '1'; } catch { /* storage unavailable */ }
    if (!seen) start();
    return () => {
      clearTimeout(timer.current);
      tour.current?.destroy();
    };
  }, [start]);

  return <button type="button" className="csv-tool-toggle" onClick={start}>Tour</button>;
}
