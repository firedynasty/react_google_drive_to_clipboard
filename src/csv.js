export function parseCsvRows(text) {
  const rows = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        current += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        current += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        rows.push(current);
        current = '';
      } else if (ch === '\n' || (ch === '\r' && text[i + 1] === '\n')) {
        rows.push(current);
        current = '';
        if (ch === '\r') i++;
        return { cells: rows, rest: text.slice(i + 1) };
      } else {
        current += ch;
      }
    }
  }
  rows.push(current);
  return { cells: rows, rest: '' };
}

export function parseCsv(text) {
  const result = [];
  let remaining = text.trim();
  while (remaining.length > 0) {
    const { cells, rest } = parseCsvRows(remaining);
    result.push(cells);
    remaining = rest;
  }
  return result;
}

// Tab-separated text pastes straight into Sheets cells, unlike CSV.
export function toSheetsTsv(rows) {
  return rows.map((row) => row.map((cell) => {
    const value = cell.replace(/[\t\r\n]+/g, ' ');
    // A leading apostrophe keeps "4/4" from becoming a date and "=..." from running as a formula.
    return /^(\d{1,2}\/\d{1,2}$|=)/.test(value) ? `'${value}` : value;
  }).join('\t')).join('\n');
}
