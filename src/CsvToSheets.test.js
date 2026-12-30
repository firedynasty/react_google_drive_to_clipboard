import { parseCsv, toSheetsTsv } from './csv';

test('turns CSV into tab-separated cells that Sheets keeps as typed', () => {
  const rows = parseCsv('Size,Colors,Cost\r\n6x9,4/4,"$1,260.00"');
  expect(toSheetsTsv(rows)).toBe("Size\tColors\tCost\n6x9\t'4/4\t$1,260.00");
});
