import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { Simulate } from 'react-dom/test-utils';
import DriveTerminal from './DriveTerminal';

const FOLDER = 'application/vnd.google-apps.folder';
const ROOT = [{ id: 'root', name: 'My Drive' }];
const folder = (id, name = id) => ({ id, name, mimeType: FOLDER });

let container;
let root;
let contents;
let denied;
let ensureFreshToken;
let openFile;

beforeEach(() => {
  localStorage.clear();
  global.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  contents = {
    root: [folder('Documents'), folder('Other')],
    Documents: [folder('notes'), { id: 'readme', name: 'README.txt', mimeType: 'text/plain' }],
    notes: [folder('technical')],
    technical: [folder('codex')],
    codex: [],
    Other: [],
  };
  denied = new Set();
  ensureFreshToken = jest.fn(async () => 'test-token');
  openFile = jest.fn();
  global.fetch = jest.fn(async (url, options = {}) => {
    const parsed = new URL(url);
    if (parsed.pathname === '/drive/v3/files/readme' && parsed.searchParams.get('alt') === 'media') {
      return { ok: true, text: async () => 'My reading notes' };
    }
    const query = parsed.searchParams.get('q');
    const id = query?.match(/^'([^']+)' in parents/)?.[1];
    if (id) {
      if (denied.has(id)) return { ok: false, json: async () => ({ error: { message: 'Folder unavailable' } }) };
      return { ok: true, status: 200, json: async () => ({ files: contents[id] || [] }) };
    }
    if (options.method === 'POST') {
      const body = JSON.parse(options.body);
      const created = { id: 'new-folder', name: body.name, mimeType: body.mimeType };
      contents[body.parents[0]].push(created);
      return { ok: true, status: 200, json: async () => created };
    }
    throw new Error(`Unexpected request: ${url}`);
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  delete global.fetch;
});

const render = async (props = {}) => {
  await act(async () => {
    root.render(<DriveTerminal ensureFreshToken={ensureFreshToken} openFile={openFile} {...props} />);
  });
};
const click = async (element) => {
  expect(element).toBeTruthy();
  expect(element.disabled).toBe(false);
  await act(async () => element.click());
};
const button = (label) => container.querySelector(`button[aria-label="${label}"]`);
const crumb = (name) => [...container.querySelectorAll('.term-breadcrumb')].find((entry) => entry.textContent === name);
const entry = (name) => container.querySelector(`.drive-explorer-entry[title="Go to ${name}"]`);
const currentPath = () => JSON.parse(localStorage.getItem('driveTerminal.cwd'));
const parentSection = () => container.querySelector('.drive-explorer-parent');
const parentEntries = () => [...container.querySelectorAll('.drive-explorer-parent .drive-explorer-entry')];
const parentEntry = (name) => parentEntries().find((item) => item.title === `Go to ${name}`);
const command = async (value) => {
  const input = container.querySelector('.term-input');
  await act(async () => Simulate.change(input, { target: { value } }));
  await act(async () => Simulate.keyDown(input, { key: 'Enter' }));
};

test('restores a deep path and makes each ancestor clickable', async () => {
  const saved = [...ROOT, folder('Documents'), folder('notes'), folder('technical'), folder('codex')];
  localStorage.setItem('driveTerminal.cwd', JSON.stringify(saved));
  await render();
  expect(container.querySelectorAll('.term-breadcrumb').length).toBe(5);
  expect(crumb('codex').getAttribute('aria-current')).toBe('page');
  await click(crumb('technical'));
  expect(currentPath().map((part) => part.name)).toEqual(['My Drive', 'Documents', 'notes', 'technical']);
  expect(entry('codex')).toBeTruthy();
  expect(container.querySelector('.term-body').textContent).toContain('cd ~/Documents/notes/technical');
});

test('shell cd, sidebar folders, file opening, and Up share the same directory', async () => {
  const openSpy = jest.spyOn(window, 'open').mockImplementation(() => null);
  try {
    await render();
    await command('cd Documents');
    expect(crumb('Documents').getAttribute('aria-current')).toBe('page');
    await click(container.querySelector('.drive-explorer-entry[title="Open README.txt in Google Drive"]'));
    expect(openSpy).toHaveBeenCalledWith(
      'https://drive.google.com/file/d/readme/view',
      '_blank',
      'noopener,noreferrer,popup,width=1200,height=800'
    );
    expect(openFile).not.toHaveBeenCalled();
    await click(entry('notes'));
    expect(currentPath().map((part) => part.id)).toEqual(['root', 'Documents', 'notes']);
    await click(button('Up one folder'));
    expect(currentPath().map((part) => part.id)).toEqual(['root', 'Documents']);
    await click(crumb('My Drive'));
    expect(button('Up one folder').disabled).toBe(true);
  } finally {
    openSpy.mockRestore();
  }
});

test('clicking a file in terminal output opens Google Drive directly without previewing', async () => {
  const openSpy = jest.spyOn(window, 'open').mockImplementation(() => null);
  try {
    await render();
    await command('cd Documents');
    const readmeEntry = [...container.querySelectorAll('.term-entry.term-file')].find((item) => item.textContent.includes('README.txt'));
    await act(async () => readmeEntry.click());
    expect(openSpy).toHaveBeenCalledWith(
      'https://drive.google.com/file/d/readme/view',
      '_blank',
      'noopener,noreferrer,popup,width=1200,height=800'
    );
    expect(openFile).not.toHaveBeenCalled();
    expect(container.querySelector('.term-body').textContent).toContain('https://drive.google.com/file/d/readme/view');
  } finally {
    openSpy.mockRestore();
  }
});

test('clicking a folder in terminal output also updates the explorer', async () => {
  await render();
  await command('ls');
  const documents = [...container.querySelectorAll('.term-entry')].find((item) => item.textContent.includes('Documents'));
  await act(async () => documents.click());
  expect(crumb('Documents').getAttribute('aria-current')).toBe('page');
  expect(entry('notes')).toBeTruthy();
  expect(parentEntry('Documents').getAttribute('aria-current')).toBe('location');
});

test('Back and Forward follow visits and a new branch discards forward history', async () => {
  await render();
  expect(button('Back').disabled).toBe(true);
  await click(entry('Documents'));
  await click(entry('notes'));
  await click(button('Back'));
  expect(currentPath().at(-1).id).toBe('Documents');
  await click(button('Forward'));
  expect(currentPath().at(-1).id).toBe('notes');
  await click(button('Back'));
  await click(crumb('My Drive'));
  await click(entry('Other'));
  expect(button('Forward').disabled).toBe(true);
  await click(button('Back'));
  expect(currentPath()).toEqual(ROOT);
});

test('parent list shows folders only, highlights the current folder, and navigates between siblings', async () => {
  contents.Documents = [folder('notes'), folder('archive'), { id: 'readme', name: 'README.txt', mimeType: 'text/plain' }];
  contents.archive = [];
  await render();
  expect(parentSection()).toBeNull();
  expect(container.querySelector('nav[aria-label="Recent folders"]')).toBeNull();

  await click(entry('Documents'));
  await click(entry('notes'));
  expect(parentSection().querySelector('h3').textContent).toBe('In Documents');
  expect(parentEntries().map((item) => item.title)).toEqual(['Go to notes', 'Go to archive']);
  expect(parentSection().textContent).not.toContain('README.txt');
  expect(parentEntry('notes').getAttribute('aria-current')).toBe('location');
  expect(parentEntry('notes').classList.contains('active')).toBe(true);
  expect(parentEntry('archive').getAttribute('aria-current')).toBeNull();

  await click(parentEntry('archive'));
  expect(currentPath().map((part) => part.id)).toEqual(['root', 'Documents', 'archive']);
  expect(parentSection().querySelector('h3').textContent).toBe('In Documents');
  expect(parentEntry('archive').getAttribute('aria-current')).toBe('location');
  expect(parentEntry('notes').getAttribute('aria-current')).toBeNull();

  await click(parentSection().querySelector('button[aria-label="Go to parent folder"]'));
  expect(currentPath().map((part) => part.id)).toEqual(['root', 'Documents']);
  await click(crumb('My Drive'));
  expect(parentSection()).toBeNull();
});

test('failed navigation preserves the current path and visit history', async () => {
  await render();
  denied.add('Documents');
  await click(entry('Documents'));
  expect(currentPath()).toEqual(ROOT);
  expect(button('Back').disabled).toBe(true);
  expect(container.querySelector('.term-err').textContent).toBe('Folder unavailable');
  denied.delete('Documents');
  await click(entry('Documents'));
  expect(currentPath().at(-1).id).toBe('Documents');
});

test('initial load errors offer refresh and terminal mutations refresh the sidebar', async () => {
  denied.add('root');
  await render();
  expect(container.querySelector('[role="alert"]').textContent).toBe('Folder unavailable');
  denied.clear();
  await click(button('Refresh folder'));
  expect(entry('Documents')).toBeTruthy();
  await command('mkdir "new notes"');
  expect(entry('new notes')).toBeTruthy();
  contents.root.push(folder('external-change'));
  await command('ls');
  expect(entry('external-change')).toBeTruthy();
});

test('sidebar navigates by ID when folder names are duplicated or contain slashes', async () => {
  contents.root = [folder('first', 'Notes'), folder('second', 'Notes'), folder('slash', 'ideas/drafts')];
  await render();
  await click(container.querySelectorAll('.drive-explorer-entry[title="Go to Notes"]')[1]);
  expect(currentPath().at(-1).id).toBe('second');
  await click(button('Back'));
  await click(entry('ideas/drafts'));
  expect(currentPath().at(-1)).toEqual({ id: 'slash', name: 'ideas/drafts' });
  await click(parentEntries().filter((item) => item.title === 'Go to Notes')[1]);
  expect(currentPath().at(-1).id).toBe('second');
});

test('filters current contents, resets the filter on navigation, and remembers a hidden explorer', async () => {
  await render();
  const filter = container.querySelector('.drive-explorer-filter');
  await act(async () => Simulate.change(filter, { target: { value: 'Doc' } }));
  expect(entry('Other')).toBeNull();
  await click(entry('Documents'));
  expect(container.querySelector('.drive-explorer-filter').value).toBe('');
  expect(entry('notes')).toBeTruthy();
  await click(container.querySelector('.term-explorer-toggle'));
  expect(container.querySelector('.drive-explorer')).toBeNull();
  expect(localStorage.getItem('driveTerminal.explorer')).toBe('false');
  await command('cd notes');
  await click(container.querySelector('.term-explorer-toggle'));
  expect(entry('technical')).toBeTruthy();
});

test('hidden terminal waits until visible before loading the explorer', async () => {
  await render({ visible: false });
  expect(fetch).not.toHaveBeenCalled();
  await render({ visible: true });
  expect(entry('Documents')).toBeTruthy();
});


test('gdwatch opens the current folder feed inside the app, follows cd, and stops', async () => {
  await render();
  await command('cd Documents');
  expect(container.querySelector('.drive-notes')).toBeNull();
  await command('gdwatch');
  expect(container.querySelector('.drive-notes').textContent).toContain('Notes in Documents');
  expect(container.querySelector('.drive-note-body').textContent).toBe('My reading notes');
  expect(container.querySelector('.term-err')).toBeNull();
  await command('cd notes');
  expect(container.querySelector('.drive-notes').textContent).toContain('Notes in notes');
  expect(container.textContent).not.toContain('My reading notes');
  await command('gdwatch status');
  expect(container.querySelector('.term-body').textContent).toContain('Folder notes: open');
  await command('gdwatch stop');
  expect(container.querySelector('.drive-notes')).toBeNull();
  expect(container.querySelector('.term-body').textContent).toContain('Folder notes closed');
});

test('folder notes load with the explorer hidden and expose a button to open them', async () => {
  localStorage.setItem('driveTerminal.explorer', 'false');
  localStorage.setItem('driveTerminal.cwd', JSON.stringify([...ROOT, { id: 'Documents', name: 'Documents' }]));
  await render();
  expect(fetch).not.toHaveBeenCalled();
  const read = [...container.querySelectorAll('button')].find(node => node.textContent === 'Read folder notes');
  await click(read);
  expect(container.querySelector('.drive-note-body').textContent).toBe('My reading notes');
  expect(container.querySelector('.drive-explorer')).toBeNull();
  contents.Documents.push({ id: 'new-doc', name: 'New doc', mimeType: 'application/vnd.google-apps.document' });
  await click([...container.querySelectorAll('button')].find(node => node.textContent === 'Refresh folder'));
  expect(container.querySelector('[data-note-id="new-doc"]')).toBeTruthy();
});

test('; and && chain commands, each starting from where the last one left off', async () => {
  await render();
  await command('c docu;c notes;c tech');
  expect(currentPath().map((s) => s.name)).toEqual(['My Drive', 'Documents', 'notes', 'technical']);
  await command('cd ~ && c docu && c notes');
  expect(currentPath().map((s) => s.name)).toEqual(['My Drive', 'Documents', 'notes']);
  await command('cd ~ && cd nope && c docu');
  expect(currentPath().map((s) => s.name)).toEqual(['My Drive']);
  await command('cd nope; c docu;');
  expect(currentPath().map((s) => s.name)).toEqual(['My Drive', 'Documents']);
  await command('echo "a; b && c"');
  expect(container.querySelector('.term-body').textContent).toContain('a; b && c');
});

test('/ starts jump mode: folders are entered as soon as one matches, without Enter', async () => {
  contents.Documents.push(folder('notesReplacement'));
  await render();
  const input = () => container.querySelector('.term-input');
  const type = async (letters) => {
    for (const letter of letters) await act(async () => Simulate.change(input(), { target: { value: input().value + letter } }));
  };
  const key = async (name) => act(async () => Simulate.keyDown(input(), { key: name }));
  const names = () => currentPath().map((s) => s.name);

  await type('/');
  await type('docu');
  expect(names()).toEqual(['My Drive', 'Documents']);
  expect(input().value).toBe('');
  await type('notes');
  expect(names()).toEqual(['My Drive', 'Documents']);
  await type('/');
  expect(names()).toEqual(['My Drive', 'Documents', 'notes']);
  await type('tech');
  expect(names()).toEqual(['My Drive', 'Documents', 'notes', 'technical']);
  await key('Backspace');
  expect(names()).toEqual(['My Drive', 'Documents', 'notes']);
  await key('Escape');
  await command('cd ~');
  expect(names()).toEqual(['My Drive']);
});

test('cd accepts part of a folder name, but other commands still need the full name', async () => {
  contents.root = [folder('claude work'), folder('claude_reference'), folder('git'), { id: 'f', name: 'gitnotes', mimeType: 'text/plain' }];
  contents['claude work'] = [folder('deep')];
  await render();
  await command('cd git');
  expect(currentPath().map((s) => s.name)).toEqual(['My Drive', 'git']);
  await command('cd ~');
  await command('cd Cla');
  expect(currentPath().map((s) => s.name)).toEqual(['My Drive', 'claude work']);
  expect(container.querySelector('.term-body').textContent).toContain('Cla also matches: claude_reference');
  await command('cd ~');
  await command('cd cl/de');
  expect(currentPath().map((s) => s.name)).toEqual(['My Drive', 'claude work', 'deep']);
  await command('cd ~');
  await command('cd ref');
  expect(currentPath().map((s) => s.name)).toEqual(['My Drive', 'claude_reference']);
  await command('cd ~');
  await command('cd nope');
  expect(container.querySelector('.term-err').textContent).toContain('nope: No such file or folder');
  await command('ls cl');
  expect(container.querySelector('.term-body').textContent).toContain('cl: No such file or folder');
});

test('recent supports filtering by sheets/docs and custom count', async () => {
  await render();
  const baseFetch = global.fetch;
  const seenUrls = [];
  global.fetch = jest.fn(async (url, options) => {
    const parsed = new URL(url);
    const q = parsed.searchParams.get('q') || '';
    if (q.includes('mimeType=')) {
      seenUrls.push({ q, pageSize: parsed.searchParams.get('pageSize') });
      return { ok: true, status: 200, json: async () => ({ files: [{ id: 's1', name: 'Tracker', mimeType: 'application/vnd.google-apps.spreadsheet' }] }) };
    }
    return baseFetch(url, options);
  });

  await command('recent sheets 20');
  expect(seenUrls[0].pageSize).toBe('20');
  expect(seenUrls[0].q).toContain("mimeType='application/vnd.google-apps.spreadsheet'");
  expect(seenUrls[0].q).not.toContain('document');
  expect(container.querySelector('.term-body').textContent).toContain('Tracker');

  await command('recent docs 15');
  expect(seenUrls[1].pageSize).toBe('15');
  expect(seenUrls[1].q).toContain("mimeType='application/vnd.google-apps.document'");
  expect(seenUrls[1].q).not.toContain('spreadsheet');
});

test('a file picked from Recent takes the shell to its folder', async () => {
  const driveFetch = global.fetch;
  global.fetch = jest.fn(async (url, options) => {
    const { pathname } = new URL(url);
    if (pathname === '/drive/v3/files/r1') return { ok: true, status: 200, json: async () => ({ id: 'r1', parents: ['Documents'] }) };
    if (pathname === '/drive/v3/files/Documents') {
      return { ok: true, status: 200, json: async () => ({ id: 'Documents', name: 'Documents', parents: ['top'] }) };
    }
    if (pathname === '/drive/v3/files/top') return { ok: true, status: 200, json: async () => ({ id: 'top', name: 'My Drive' }) };
    return driveFetch(url, options);
  });
  await render();
  await render({ goToFile: { id: 'r1', name: 'Journal' } });
  expect(currentPath()).toEqual([...ROOT, { id: 'Documents', name: 'Documents' }]);
  expect(container.textContent).toContain('"Journal" is in this folder');
  expect(openFile).not.toHaveBeenCalled();
});

describe('pbpaste >> $f', () => {
  const doc = { id: 'd1', name: 'Journal', mimeType: 'application/vnd.google-apps.document' };
  let readText;
  let writes;

  beforeEach(() => {
    readText = jest.fn(async () => 'see https://example.com\nbye\n');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { readText } });
    writes = [];
    const driveFetch = global.fetch;
    global.fetch = jest.fn(async (url, options = {}) => {
      if (!url.startsWith('https://docs.googleapis.com/')) return driveFetch(url, options);
      if (options.method === 'POST') writes.push(JSON.parse(options.body));
      const body = { content: [{ endIndex: 7, paragraph: { elements: [{ textRun: { content: 'hello\n' } }] } }] };
      return { ok: true, status: 200, json: async () => ({ body }) };
    });
  });

  const output = () => container.textContent;

  test('does nothing until a file is tagged', async () => {
    await render();
    await command('pbpaste >> $f');
    expect(output()).toContain('$f is not set');
    expect(readText).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  test('appends the clipboard to the tagged doc', async () => {
    await render({ taggedFile: doc });
    expect(output()).toContain('$f = Journal (Google Doc)');
    await command('pbpaste >> $f');
    expect(writes[0].requests[0]).toEqual({ insertText: { location: { index: 6 }, text: '\nsee https://example.com\nbye' } });
    expect(writes[0].requests[2].updateTextStyle.range).toEqual({ startIndex: 11, endIndex: 30 });
    expect(output()).toContain('appended 2 lines to "Journal"');
  });

  test('the 🏷 button appends the clipboard it already read', async () => {
    await render({ taggedFile: doc });
    await render({ taggedFile: doc, pasteRequest: { text: Promise.resolve('from the button') } });
    expect(writes[0].requests[0].insertText.text).toBe('\nfrom the button');
    expect(writes).toHaveLength(1);
    expect(output()).toContain('appended 1 line to "Journal"');
  });

  test('refuses to overwrite with a single >', async () => {
    await render({ taggedFile: doc });
    await command('pbpaste > $f');
    expect(output()).toContain('only appends');
    expect(writes).toEqual([]);
  });
});
