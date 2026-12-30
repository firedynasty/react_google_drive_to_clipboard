// Adds text to the end of a Google Doc or Sheet, for the shell's "pbpaste >> $f".
// Only ever appends: nothing already in the file is replaced.
import { parseCsv } from './csv';

const DOC_MIME = 'application/vnd.google-apps.document';
const SHEET_MIME = 'application/vnd.google-apps.spreadsheet';

// Tabs mean cells copied from a sheet. Commas count as CSV only when every line has the same number
// of columns and none starts with a space, so "Yes, I agree" stays in one cell.
export const textToRows = (text) => {
  const lines = text.split('\n');
  if (text.includes('\t')) return lines.map((line) => line.split('\t'));
  const rows = parseCsv(text);
  const width = rows[0]?.length;
  const isCsv = width > 1 && rows.every((row) => row.length === width && row.every((cell) => !/^ /.test(cell)));
  return isCsv ? rows : lines.map((line) => [line]);
};

const appendToDoc = async (api, id, text) => {
  const base = `https://docs.googleapis.com/v1/documents/${id}`;
  const doc = await api(base);
  const last = doc.body.content[doc.body.content.length - 1];
  const lastText = (last.paragraph?.elements || []).map((e) => e.textRun?.content || '').join('');
  const end = last.endIndex - 1; // just before the document's closing newline
  const prefix = lastText === '\n' ? '' : '\n';
  const start = end + prefix.length;

  const requests = [
    { insertText: { location: { index: end }, text: prefix + text } },
    // Don't carry a link over from the text above.
    { updateTextStyle: { range: { startIndex: start, endIndex: start + text.length }, textStyle: {}, fields: 'link' } },
  ];
  for (const match of text.matchAll(/https?:\/\/\S+/g)) {
    requests.push({
      updateTextStyle: {
        range: { startIndex: start + match.index, endIndex: start + match.index + match[0].length },
        textStyle: { link: { url: match[0] } },
        fields: 'link',
      },
    });
  }
  await api(`${base}:batchUpdate`, { method: 'POST', body: JSON.stringify({ requests }) });
};

// A range with no sheet name means the first tab.
const appendToSheet = (api, id, text) => api(
  `https://sheets.googleapis.com/v4/spreadsheets/${id}/values/A1:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
  { method: 'POST', body: JSON.stringify({ values: textToRows(text) }) }
);

// Resolves to the number of lines added.
export const appendToFile = async (api, file, clipboardText) => {
  const text = clipboardText.replace(/\r\n?/g, '\n').replace(/\n+$/, '');
  if (!text.trim()) throw new Error('pbpaste: the clipboard is empty');
  if (file.mimeType === DOC_MIME) await appendToDoc(api, file.id, text);
  else if (file.mimeType === SHEET_MIME) await appendToSheet(api, file.id, text);
  else throw new Error(`pbpaste: ${file.name} isn't a Google Doc or Sheet`);
  return text.split('\n').length;
};
