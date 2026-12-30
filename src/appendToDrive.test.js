import { textToRows } from './appendToDrive';

test('splits tabs and tidy CSV into columns, but keeps sentences in one cell', () => {
  expect(textToRows('a\tb\nc\td')).toEqual([['a', 'b'], ['c', 'd']]);
  expect(textToRows('a,b\nc,"d,e"')).toEqual([['a', 'b'], ['c', 'd,e']]);
  expect(textToRows('Yes, I agree')).toEqual([['Yes, I agree']]);
  expect(textToRows('one\ntwo')).toEqual([['one'], ['two']]);
});
