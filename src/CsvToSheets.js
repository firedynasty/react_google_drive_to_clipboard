import React, { useState } from 'react';
import { parseCsv, toSheetsTsv } from './csv';

export default function CsvToSheets() {
  const [text, setText] = useState('');
  const [message, setMessage] = useState('');
  // Chat replies often arrive wrapped in ``` fences.
  const rows = parseCsv(text.replace(/^\s*```.*$/gm, ''));

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(toSheetsTsv(rows));
      setMessage('Copied. Click a cell in Google Sheets and paste.');
    } catch (e) {
      setMessage('The browser blocked copying. Try again.');
    }
  };

  return (
    <section className="csv-tool" aria-label="CSV to Sheets">
      <textarea
        aria-label="CSV text"
        placeholder="Paste CSV text here…"
        rows={6}
        value={text}
        onChange={(e) => { setText(e.target.value); setMessage(''); }}
      />
      <div className="csv-tool-actions">
        <button type="button" onClick={copy} disabled={rows.length === 0}>Copy for Sheets</button>
        <button type="button" onClick={() => { setText(''); setMessage(''); }} disabled={!text}>Clear</button>
        <span role="status">{message}</span>
      </div>
      {rows.length > 0 && (
        <div className="csv-table-wrapper">
          <table className="csv-table">
            <thead>
              <tr>{rows[0].map((cell, i) => <th key={i}>{cell}</th>)}</tr>
            </thead>
            <tbody>
              {rows.slice(1).map((row, ri) => (
                <tr key={ri}>{row.map((cell, ci) => <td key={ci}>{cell}</td>)}</tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
