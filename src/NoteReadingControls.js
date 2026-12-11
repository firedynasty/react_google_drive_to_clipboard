import React, { useEffect, useState } from 'react';
import './NoteReadingControls.css';

const MIN_FONT_SIZE = 12;
const MAX_FONT_SIZE = 32;
const clampFontSize = size => Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, size));

export function useNoteReadingPreferences() {
  const [formatted, setFormatted] = useState(() => {
    try { return localStorage.getItem('driveTerminal.notesMarkdown') !== '0'; } catch { return true; }
  });
  const [fontSize, setFontSize] = useState(() => {
    try {
      const saved = parseInt(localStorage.getItem('driveTerminal.notesFontSize'), 10);
      return Number.isFinite(saved) ? clampFontSize(saved) : 17;
    } catch { return 17; }
  });
  const [expandAll, setExpandAll] = useState(() => {
    try { return localStorage.getItem('driveTerminal.notesExpanded') === '1'; } catch { return false; }
  });
  useEffect(() => {
    try { localStorage.setItem('driveTerminal.notesMarkdown', formatted ? '1' : '0'); } catch { /* storage unavailable */ }
  }, [formatted]);
  useEffect(() => {
    try { localStorage.setItem('driveTerminal.notesFontSize', String(fontSize)); } catch { /* storage unavailable */ }
  }, [fontSize]);
  useEffect(() => {
    try { localStorage.setItem('driveTerminal.notesExpanded', expandAll ? '1' : '0'); } catch { /* storage unavailable */ }
  }, [expandAll]);
  return { formatted, setFormatted, fontSize, adjustFontSize: amount => setFontSize(size => clampFontSize(size + amount)), expandAll, setExpandAll };
}

export default function NoteReadingControls({ preferences }) {
  const { fontSize, adjustFontSize, expandAll, setExpandAll } = preferences;
  return (
    <div className="note-reading-controls" role="group" aria-label="Note reading controls">
      <button type="button" className="note-home-btn" onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })} title="Scroll back to the top of the page">Home</button>
      <button
        type="button"
        className={`drive-notes-expand-all${expandAll ? ' active' : ''}`}
        aria-pressed={expandAll}
        onClick={() => setExpandAll(!expandAll)}
        title={expandAll ? 'Long notes are shown in full. Click to collapse them all behind Read more' : 'Long notes are collapsed. Click to show them all in full'}
      >State: {expandAll ? 'Expanded' : 'Collapsed'}</button>
      <button type="button" disabled={fontSize <= MIN_FONT_SIZE} onClick={() => adjustFontSize(-1)} aria-label="Decrease note font size" title="Smaller note text">A−</button>
      <output aria-label="Note font size">{fontSize}px</output>
      <button type="button" disabled={fontSize >= MAX_FONT_SIZE} onClick={() => adjustFontSize(1)} aria-label="Increase note font size" title="Larger note text">A+</button>
    </div>
  );
}
