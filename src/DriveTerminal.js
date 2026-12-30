import React, { useState, useEffect, useRef, useCallback } from 'react';
import DriveExplorer from './DriveExplorer';
import DriveNotesFeed from './DriveNotesFeed';
import { appendToFile } from './appendToDrive';

// Bash-style shell over the Google Drive API: cd / ls / mv / rm / mkdir / open / recent / find.
// The current folder and command history persist in localStorage so the shell "stays" where you left it.

const FOLDER_MIME = 'application/vnd.google-apps.folder';
const SHEET_MIME = 'application/vnd.google-apps.spreadsheet';
const DOC_MIME = 'application/vnd.google-apps.document';
const ROOT = [{ id: 'root', name: 'My Drive' }];
const CWD_KEY = 'driveTerminal.cwd';
const HISTORY_KEY = 'driveTerminal.history';
const ALIAS_KEY = 'driveTerminal.aliases';
const EXPLORER_KEY = 'driveTerminal.explorer';
const NOTES_KEY = 'driveTerminal.notesFeed';
// Starting "~/.zshrc" — edit with alias / unalias, saved per browser.
const DEFAULT_ALIASES = {
  dir: 'ls',
  ll: 'ls -l',
  la: 'ls',
  l: 'ls',
  cat: 'open',
  opens: "open -a 'google chrome'",
  gdopen: 'web',
  finds: 'find -d -here', // folder-name search under the current folder
  c: 'cd',
  '..': 'cd ..',
  trees: `echo 'tree -d -L 2 -I "node_modules"'`,
};

const HELP = [
  'ls [-l] [path]        list folder (click an entry to cd/open it)',
  'cd [path]             change folder  ( ..  /  ~  a/b  "name with spaces" ); part of a name is enough',
  'pwd                   print current path',
  'gdwatch [stop|status]  read all notes in this folder together below the shell; follows cd',
  'open <name|#>         load a file into the viewer',
  'open -a chrome <name> open in a new browser tab (Docs/Sheets editor); also: web <name>',
  'web [name|#]          open in a new browser tab by link (no name = current folder); alias: gdopen',
  'which <name|#>        print full path + link   ( which notes | pbcopy )',
  'mv <src...> <dest>    move into folder dest, or rename a single src',
  'cp <src> [dest]       copy a file (Drive copy) into a folder or as a new name',
  'rm <name...>          move to Drive trash (recoverable)',
  'mkdir <name>          create a folder',
  'vim <name>            open a file, creating it if new (name.txt = text file, no extension = Google Doc)',
  'recent [docs|sheets] [N]  most recently viewed Docs/Sheets (default 10, numbered)',
  'find [-d] <text>      search all of Drive by name (numbered); -d = folders only',
  'find -here [-d] [-L N] <text>   search only under the current folder (default 3 levels, max 6)',
  'finds <text>          alias for  find -d -here  : folder names under here, with where each lives',
  'tree [-d] [-L N] [-I "a|b*"] [path]   folder tree (default depth 2, max 6)',
  'echo <text>           print text',
  'clear                 clear the screen (also Ctrl+L)',
  '',
  'Jump:   press / on an empty prompt, then type folder names: it enters a folder once only one matches.',
  '        name/ picks an exact name, Backspace goes up, Esc returns to the prompt.',
  'Chain:  cmd; cmd  runs both    cmd && cmd  stops if the first fails    e.g.  cd ~; c docu; c notes',
  '',
  'alias                 list aliases (your ~/.zshrc)',
  "alias name='cmd'      add an alias, e.g. alias docs='cd Documents'",
  'unalias <name>        remove an alias',
  'pbpaste >> $f         append the clipboard to the file last picked in Recent',
  '',
  'Pipes:  cmd | pbcopy    cmd | grep [-i|-v] text    cmd | head [-n N]    cmd | wc -l',
  '        e.g.  pwd | pbcopy     dir | grep -i chess | pbcopy',
  '',
  'Tab completes names (press Tab again to cycle matches, Shift+Tab back), ↑/↓ walk history, # refers to the last recent/find list.',
  'Click (or right-click) a file in the explorer or terminal to gdopen it in Google Drive.',
  'Anywhere a name goes you can paste a Drive link:  mv notes https://drive.google.com/drive/folders/…',
];

const loadJSON = (key, fallback) => {
  try {
    const v = JSON.parse(localStorage.getItem(key));
    return v ?? fallback;
  } catch {
    return fallback;
  }
};
const saveJSON = (key, value) => {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage unavailable */ }
};

// Split a command line into tokens, honouring "double", 'single' quotes and backslash escapes.
// Returns tokens plus the raw start index of the last token (for tab completion).
const tokenize = (line) => {
  const tokens = [];
  let cur = '';
  let inToken = false;
  let quote = null;
  let lastStart = line.length;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (c === '\\' && quote === '"' && i + 1 < line.length) cur += line[++i];
      else cur += c;
    } else if (c === '"' || c === "'") {
      if (!inToken) { inToken = true; lastStart = i; }
      quote = c;
    } else if (c === '\\' && i + 1 < line.length) {
      if (!inToken) { inToken = true; lastStart = i; }
      cur += line[++i];
    } else if (/\s/.test(c)) {
      if (inToken) { tokens.push(cur); cur = ''; inToken = false; }
    } else {
      if (!inToken) { inToken = true; lastStart = i; }
      cur += c;
    }
  }
  if (inToken) tokens.push(cur);
  const endsWithSpace = !inToken;
  return { tokens, lastStart: endsWithSpace ? line.length : lastStart, endsWithSpace };
};

// Split at the separators that aren't inside quotes or escaped. `seps` lists the longer ones first.
// Each part records the separator that came before it.
const splitUnquoted = (line, seps) => {
  const parts = [];
  let cur = '';
  let before = null;
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (c === '\\' && quote === '"' && i + 1 < line.length) { cur += c + line[++i]; continue; }
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '\\' && i + 1 < line.length) {
      cur += c + line[++i];
      continue;
    } else {
      const sep = seps.find((s) => line.startsWith(s, i));
      if (sep) {
        parts.push({ text: cur.trim(), before });
        cur = '';
        before = sep;
        i += sep.length - 1;
        continue;
      }
    }
    cur += c;
  }
  parts.push({ text: cur.trim(), before });
  return parts;
};

const splitPipes = (line) => splitUnquoted(line, ['|']).map((part) => part.text);
// "a; b" runs both; "a && b" runs b only if a worked. "||" is matched so it isn't read as a chain.
const splitChain = (line) => splitUnquoted(line, ['&&', '||', ';']).reduce((chain, part) => {
  if (part.before === '||') chain[chain.length - 1].text += ` || ${part.text}`;
  else chain.push(part);
  return chain;
}, []).filter((part) => part.text);

// Jump mode: the first point in the typed text that singles out a folder, by the start of its name.
// A trailing "/" picks the exact name, for names that begin other names (notes / notesReplacement).
const findJump = (text, folders) => {
  for (let i = 1; i <= text.length; i++) {
    const typed = text.slice(0, i).toLowerCase();
    const slash = typed.endsWith('/');
    const name = slash ? typed.slice(0, -1) : typed;
    const starts = folders.filter((f) => f.name.toLowerCase().startsWith(name));
    const exact = slash && starts.find((f) => f.name.toLowerCase() === name);
    const target = exact || (starts.length === 1 && starts[0]);
    if (target) return { target, slash, typed: name, rest: text.slice(i) };
  }
  return null;
};
// After a jump, letters that carry on the name just matched ("ocu" after "d" → Documents) are dropped.
const SWALLOW_MS = 800;
const swallow = (pending, text) => {
  let out = text;
  while (out && pending.rest && out[0].toLowerCase() === pending.rest[0]) {
    out = out.slice(1);
    pending.rest = pending.rest.slice(1);
  }
  if (out) pending.rest = '';
  return out;
};

const quoteArg =(s) => (/[\s"'\\;|]|&&/.test(s) ? `"${s.replace(/(["\\])/g, '\\$1')}"` : s);

const iconFor = (mimeType) => {
  if (mimeType === FOLDER_MIME) return '📁';
  if (mimeType === SHEET_MIME) return '📊';
  if (mimeType === DOC_MIME) return '📄';
  return '📎';
};

const driveUrl = (f) => {
  if (f.mimeType === FOLDER_MIME) {
    return f.id === 'root' ? 'https://drive.google.com/drive/my-drive' : `https://drive.google.com/drive/folders/${f.id}`;
  }
  if (f.mimeType === DOC_MIME) return `https://docs.google.com/document/d/${f.id}/edit`;
  if (f.mimeType === SHEET_MIME) return `https://docs.google.com/spreadsheets/d/${f.id}/edit`;
  if (f.mimeType === 'application/vnd.google-apps.presentation') return `https://docs.google.com/presentation/d/${f.id}/edit`;
  return `https://drive.google.com/file/d/${f.id}/view`;
};

const pathString = (cwd) => {
  if (cwd[0]?.id !== 'root') return '/' + cwd.map((c) => c.name).join('/'); // e.g. a shared folder outside My Drive
  return cwd.length === 1 ? '~' : '~/' + cwd.slice(1).map((c) => c.name).join('/');
};

const isFolderStack = (value) => Array.isArray(value) && value.length > 0 &&
  value.every((folder) => folder && typeof folder.id === 'string' && typeof folder.name === 'string');

const DriveTerminal = ({ ensureFreshToken, openFile, onClose, visible = true, modalOpen = false, readingPreferences, taggedFile = null, goToFile = null, pasteRequest = null }) => {
  const [cwd, setCwd] = useState(() => {
    const saved = loadJSON(CWD_KEY, ROOT);
    return isFolderStack(saved) ? saved : ROOT;
  });
  const [notesOpen, setNotesOpen] = useState(() => loadJSON(NOTES_KEY, false) === true);
  const notesRef = useRef(null);
  const [explorerOpen, setExplorerOpen] = useState(() => loadJSON(EXPLORER_KEY, true) !== false);
  const [navigation, setNavigation] = useState(() => ({ entries: [cwd], index: 0 }));
  const [listing, setListing] = useState({ id: null, files: [], loading: false, error: '' });
  const [parentListing, setParentListing] = useState({ id: null, files: [], loading: false, error: '' });
  const [folderVersion, setFolderVersion] = useState(0);
  const [parentVersion, setParentVersion] = useState(0);
  const parentId = cwd.length > 1 ? cwd[cwd.length - 2].id : null;
  const [lines, setLines] = useState([{ type: 'out', text: 'Drive shell — type "help" for commands.' }]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const historyRef = useRef(loadJSON(HISTORY_KEY, []));
  const historyIdxRef = useRef(-1);
  const cycleRef = useRef(null); // Tab cycling through several matches: { list, idx }
  const cacheRef = useRef(new Map()); // folderId -> entries
  const numberedRef = useRef([]); // last recent/find list, for "open 3"
  const inputRef = useRef(null);
  const [queued, setQueued] = useState(null); // rest of an "a; b && c" line, still to run
  const [jump, setJump] = useState(null); // jump mode: letters typed so far, or null when off
  const [jumpFolders, setJumpFolders] = useState({ id: null, folders: [] });
  const swallowRef = useRef({ rest: '', at: 0 });
  const scrollRef = useRef(null);

  useEffect(() => { saveJSON(CWD_KEY, cwd); }, [cwd]);
  useEffect(() => { saveJSON(EXPLORER_KEY, explorerOpen); }, [explorerOpen]);
  useEffect(() => {
    saveJSON(NOTES_KEY, notesOpen);
    if (notesOpen && visible) notesRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  }, [notesOpen, visible]);
  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }, [lines, jump, jumpFolders]);
  // Grab focus when shown, and again when the file modal closes (e.g. Escape) so typing resumes here.
  useEffect(() => {
    if (visible && !modalOpen) inputRef.current?.focus({ preventScroll: true });
  }, [visible, modalOpen]);

  // Saved aliases layer over the defaults (so new defaults appear); unalias stores null to hide a default.
  const [aliasState, setAliases] = useState(() => ({ ...DEFAULT_ALIASES, ...loadJSON(ALIAS_KEY, {}) }));
  useEffect(() => { saveJSON(ALIAS_KEY, aliasState); }, [aliasState]);
  const aliases = Object.fromEntries(Object.entries(aliasState).filter(([, v]) => v !== null));

  // While a pipeline runs, stdout goes into captureRef as { text, file? } items instead of the screen.
  const captureRef = useRef(null);

  const print = useCallback((type, text, extra) => {
    if (captureRef.current && type !== 'err' && type !== 'cmd') {
      if (type === 'grid') {
        extra.files.forEach((f) => captureRef.current.push({ text: '', file: f }));
      } else if (type === 'link') {
        captureRef.current.push({ text: extra.url });
      } else {
        captureRef.current.push({ text, file: extra?.file });
      }
      return;
    }
    setLines((prev) => [...prev, { type, text, ...extra }]);
  }, []);

  // Say what $f points at each time a file is picked from the Recent list.
  useEffect(() => {
    if (taggedFile) print('out', `$f = ${taggedFile.name} (${taggedFile.mimeType === SHEET_MIME ? 'Google Sheet' : 'Google Doc'})`);
  }, [taggedFile, print]);

  const api = useCallback(async (url, options = {}) => {
    const token = await ensureFreshToken();
    const res = await fetch(url, {
      ...options,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(options.headers || {}) },
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error?.message || `HTTP ${res.status}`);
    }
    return res.status === 204 ? null : res.json();
  }, [ensureFreshToken]);

  const listFolder = useCallback(async (folderId, { fresh = false } = {}) => {
    if (!fresh && cacheRef.current.has(folderId)) return cacheRef.current.get(folderId);
    const q = encodeURIComponent(`'${folderId}' in parents and trashed=false`);
    let files = [];
    let pageToken = '';
    do {
      const data = await api(
        `https://www.googleapis.com/drive/v3/files?q=${q}&fields=nextPageToken,files(id,name,mimeType,modifiedTime,size)&orderBy=folder,name&pageSize=1000${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`
      );
      files = files.concat(data.files || []);
      pageToken = data.nextPageToken || '';
    } while (pageToken);
    cacheRef.current.set(folderId, files);
    setListing((previous) => previous.id === folderId ? { id: folderId, files, loading: false, error: '' } : previous);
    return files;
  }, [api]);

  useEffect(() => {
    if (!visible || (!explorerOpen && !notesOpen)) return;
    let cancelled = false;
    const id = cwd[cwd.length - 1].id;
    setListing({ id, files: [], loading: true, error: '' });
    listFolder(id).then(
      (files) => { if (!cancelled) setListing({ id, files, loading: false, error: '' }); },
      (error) => { if (!cancelled) setListing({ id, files: [], loading: false, error: error.message }); }
    );
    return () => { cancelled = true; };
  }, [cwd, visible, explorerOpen, notesOpen, listFolder, folderVersion]);

  useEffect(() => {
    if (!visible || !explorerOpen || !parentId) return;
    let cancelled = false;
    setParentListing({ id: parentId, files: [], loading: true, error: '' });
    listFolder(parentId).then(
      (files) => {
        if (!cancelled) setParentListing({
          id: parentId,
          files: files.filter((entry) => entry.mimeType === FOLDER_MIME),
          loading: false,
          error: '',
        });
      },
      (error) => { if (!cancelled) setParentListing({ id: parentId, files: [], loading: false, error: error.message }); }
    );
    return () => { cancelled = true; };
  }, [parentId, visible, explorerOpen, listFolder, parentVersion]);

  const invalidate = (...folderIds) => {
    folderIds.forEach((id) => cacheRef.current.delete(id));
    if (folderIds.includes(cwd[cwd.length - 1].id)) setFolderVersion((version) => version + 1);
    if (parentId && folderIds.includes(parentId)) setParentVersion((version) => version + 1);
  };

  // Exact name first, then case-insensitive. When a file and a folder share the name, `prefer` picks.
  // With `prefix` (cd only), part of a folder name also works: "claude" → "claude work", "ref" → "claude_reference".
  // Folders that start with it rank before folders that merely contain it; the first (listing order) wins
  // and the rest go in `alsoMatches`.
  const findChild = (entries, name, prefer, prefix, alsoMatches) => {
    const exact = entries.filter((e) => e.name === name);
    const pool = exact.length ? exact : entries.filter((e) => e.name.toLowerCase() === name.toLowerCase());
    const isWanted = (e) => (prefer === 'folder') === (e.mimeType === FOLDER_MIME);
    const hit = pool.find(isWanted) || pool[0];
    if (hit || !prefix || !name) return hit;
    const lower = name.toLowerCase();
    const folders = entries.filter((e) => e.mimeType === FOLDER_MIME);
    const starts = folders.filter((e) => e.name.toLowerCase().startsWith(lower));
    const contains = folders.filter((e) => !starts.includes(e) && e.name.toLowerCase().includes(lower));
    const matches = [...starts, ...contains];
    if (alsoMatches && matches.length > 1) alsoMatches.push(...matches.slice(1).map((e) => e.name));
    return matches[0];
  };

  // Resolve a path to { stack, entry } where stack is the folder chain containing entry.
  // For folders, entry is the folder itself; stack then ends at its parent.
  // Same-name clash: "name/" (or prefer='folder', as cd does) means the folder, plain "name" the file.
  const resolve = useCallback(async (path, prefer, prefix) => {
    const want = prefer || (path.endsWith('/') ? 'folder' : 'file');
    if (/^#\d+$/.test(path)) {
      const f = numberedRef.current[parseInt(path.slice(1), 10) - 1];
      if (!f) throw new Error(`${path}: no such entry in the last recent/find list`);
      return { stack: null, entry: f };
    }
    // A pasted Drive/Docs link (…/folders/ID, …/d/ID/…, ?id=ID) resolves straight to that item.
    const urlId = path.match(/^https?:\/\/(?:drive|docs)\.google\.com\/.*?(?:\/folders\/|\/d\/|[?&]id=)([\w-]{10,})/)?.[1];
    if (urlId) {
      const f = await api(`https://www.googleapis.com/drive/v3/files/${urlId}?fields=id,name,mimeType,parents,trashed&supportsAllDrives=true`);
      if (f.trashed) throw new Error(`${f.name}: is in the trash`);
      return { stack: null, entry: f };
    }
    let stack = path.startsWith('/') || path === '~' || path.startsWith('~/') ? [...ROOT] : [...cwd];
    const parts = path.replace(/^~/, '').split('/').filter((p) => p && p !== '.');
    // pwd prints "/My Drive/Documents/…", so accept that spelling too (unless a real folder is named "My Drive").
    if (path.startsWith('/') && parts[0] === ROOT[0].name && !findChild(await listFolder('root'), parts[0], 'folder')) parts.shift();
    if (parts.length === 0) return { stack: stack.slice(0, -1), entry: { ...stack[stack.length - 1], mimeType: FOLDER_MIME } };
    const alsoMatches = [];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (part === '..') {
        if (stack.length > 1) stack.pop();
        if (i === parts.length - 1) {
          return { stack: stack.slice(0, -1), entry: { ...stack[stack.length - 1], mimeType: FOLDER_MIME } };
        }
        continue;
      }
      const dir = stack[stack.length - 1];
      const entries = await listFolder(dir.id);
      const last = i === parts.length - 1;
      const child = findChild(entries, part, last ? want : 'folder', prefix, alsoMatches);
      if (!child) throw new Error(`${path}: No such file or folder`);
      if (i === parts.length - 1) return { stack, entry: child, alsoMatches };
      if (child.mimeType !== FOLDER_MIME) throw new Error(`${path}: Not a folder`);
      stack = [...stack, { id: child.id, name: child.name }];
    }
    return null;
  }, [cwd, listFolder, api]);

  // Folder chain above an item found by id (links, recent/find results), as a cwd-style stack.
  const ancestorsOf = async (entry) => {
    const chain = [];
    let parentId = entry.parents?.[0];
    for (let depth = 0; parentId && depth < 30; depth++) {
      const p = await api(`https://www.googleapis.com/drive/v3/files/${parentId}?fields=id,name,parents`);
      // The top of My Drive comes back as "My Drive" with no parents; use the 'root' alias like cwd does.
      chain.unshift(!p.parents && p.name === 'My Drive' ? ROOT[0] : { id: p.id, name: p.name });
      parentId = p.parents?.[0];
    }
    return chain;
  };

  const pathFromParents = async (entry) =>
    '/' + [...(await ancestorsOf(entry)).map((s) => s.name), entry.name].join('/');

  // For open/web: a bare number means "#N from the last list" unless something here is named that.
  const resolveTarget = async (arg, prefer, prefix) => {
    try {
      return await resolve(arg, prefer, prefix);
    } catch (e) {
      if (/^\d+$/.test(arg) && numberedRef.current.length) return resolve('#' + arg);
      throw e;
    }
  };

  const printListing = (entries, long) => {
    if (entries.length === 0) { print('out', '(empty)'); return; }
    if (long) {
      entries.forEach((f) => {
        const date = f.modifiedTime ? f.modifiedTime.slice(0, 16).replace('T', ' ') : '';
        const size = f.size ? `${Math.max(1, Math.round(f.size / 1024))}K` : '-';
        print('entry', `${date}  ${size.padStart(7)}  `, { file: f });
      });
    } else {
      print('grid', '', { files: entries });
    }
  };

  const printNumbered = (files) => {
    numberedRef.current = files;
    if (files.length === 0) { print('out', '(no results)'); return; }
    files.forEach((f, i) => print('entry', `${String(i + 1).padStart(2)}  `, { file: f }));
  };

  // Both the shell and explorer commit a visit only after the destination loads.
  const changeDirectory = async (next, historyIndex) => {
    const entries = await listFolder(next[next.length - 1].id, { fresh: true });
    setCwd(next);
    setNavigation((previous) => {
      if (historyIndex !== undefined) return { ...previous, index: historyIndex };
      const current = previous.entries[previous.index];
      if (current[current.length - 1].id === next[next.length - 1].id) return previous;
      const visits = [...previous.entries.slice(0, previous.index + 1), next].slice(-100);
      return { entries: visits, index: visits.length - 1 };
    });
    printListing(entries, false);
  };

  const commands = {
    help: async () => HELP.forEach((l) => print('out', l)),
    clear: async () => setLines([]),
    pwd: async () => print('out', '/' + cwd.map((c) => c.name).join('/')),
    gdwatch: async (args) => {
      if (args.length > 1 || (args[0] && !['start', 'stop', 'status'].includes(args[0]))) {
        throw new Error('usage: gdwatch [stop|status]');
      }
      if (args[0] === 'status') {
        print('out', `Folder notes: ${notesOpen ? 'open' : 'closed'} — ${pathString(cwd)}`);
        return;
      }
      const open = args[0] !== 'stop';
      setNotesOpen(open);
      print('out', open ? `Reading notes in ${pathString(cwd)} below the shell. The feed follows cd.` : 'Folder notes closed.');
    },

    ls: async (args) => {
      const long = args.includes('-l');
      const paths = args.filter((a) => a !== '-l');
      if (paths.length === 0) {
        printListing(await listFolder(cwd[cwd.length - 1].id, { fresh: true }), long);
        return;
      }
      for (const p of paths) {
        const { entry } = await resolve(p, 'folder');
        if (entry.mimeType === FOLDER_MIME) {
          if (paths.length > 1) print('out', `${p}:`);
          printListing(await listFolder(entry.id, { fresh: true }), long);
        } else {
          printListing([entry], long);
        }
      }
    },

    cd: async (args) => {
      const target = args[0];
      let next = ROOT;
      if (target && target !== '~' && target !== '/') {
        const { stack, entry, alsoMatches } = await resolveTarget(target, 'folder', true);
        if (entry.mimeType !== FOLDER_MIME) throw new Error(`cd: ${target}: Not a folder`);
        if (alsoMatches?.length) print('out', `${target} also matches: ${alsoMatches.join('  ')}`);
        const above = stack || (await ancestorsOf(entry));
        next = [...above, { id: entry.id, name: entry.name }];
      }
      // Auto-ls after every cd (like a zsh chpwd hook).
      await changeDirectory(next);
    },

    open: async (args) => {
      // macOS style: open -a "Google Chrome" <name>  → new browser tab (any app name works)
      if (args[0] === '-a') return commands.web(args.slice(2));
      if (!args[0]) throw new Error('usage: open <name|#>   or   open -a chrome <name>');
      const { entry } = await resolveTarget(args[0]);
      if (entry.mimeType === FOLDER_MIME) return commands.cd([args[0]]);
      print('out', `Opening ${entry.name}...`);
      openFile(entry.id, entry.name, entry.mimeType);
    },

    // vim <name>: open the file, creating it first if it doesn't exist. No copying a blank template needed.
    // A name with an extension (notes.txt) makes a plain text file; no extension makes a Google Doc.
    vim: async (args) => {
      if (!args[0]) throw new Error('usage: vim <name>');
      const target = args[0];
      let found = null;
      try {
        found = (await resolve(target, 'file')).entry;
      } catch (e) {
        if (!/No such file/.test(e.message)) throw e;
      }
      if (found) {
        if (found.mimeType === FOLDER_MIME) throw new Error(`vim: ${target}: Is a folder`);
        print('out', `Opening ${found.name}...`);
        return openFile(found.id, found.name, found.mimeType, { edit: true });
      }
      const slash = target.lastIndexOf('/');
      const name = target.slice(slash + 1);
      if (!name) throw new Error(`vim: ${target}: Is a folder`);
      let parent = cwd[cwd.length - 1];
      if (slash >= 0) {
        const { entry } = await resolve(target.slice(0, slash) || '/', 'folder');
        if (entry.mimeType !== FOLDER_MIME) throw new Error(`vim: ${target}: Not a folder`);
        parent = entry;
      }
      const mimeType = /\.[A-Za-z0-9]+$/.test(name) ? 'text/plain' : DOC_MIME;
      const created = await api('https://www.googleapis.com/drive/v3/files?fields=id,name,mimeType', {
        method: 'POST',
        body: JSON.stringify({ name, mimeType, parents: [parent.id] }),
      });
      invalidate(parent.id);
      print('out', `created ${created.name}`);
      openFile(created.id, created.name, created.mimeType, { edit: true });
    },

    // Open in a new browser tab by link (the web twin of the Mac terminal's gdopen). The tab is opened
    // before any network call: browsers block window.open once an await has used up the click/Enter.
    web: async (args) => {
      const tab = window.open('', '_blank');
      if (tab) tab.opener = null;
      try {
        // No name → the current folder in Drive.
        const { entry } = args[0]
          ? await resolveTarget(args[0])
          : { entry: { ...cwd[cwd.length - 1], mimeType: FOLDER_MIME } };
        const url = driveUrl(entry);
        if (tab) tab.location.href = url;
        print('link', `→ ${entry.name}  `, { url }); // clickable fallback if the popup was blocked
      } catch (e) {
        if (tab) tab.close();
        throw e;
      }
    },

    which: async (args) => {
      if (!args[0]) throw new Error('usage: which <name|#>');
      for (const a of args) {
        const { stack, entry } = await resolveTarget(a);
        const path = stack
          ? '/' + [...stack.map((s) => s.name), entry.name].join('/')
          : await pathFromParents(entry);
        print('out', path + (entry.mimeType === FOLDER_MIME ? '/' : ''));
        print('link', '', { url: driveUrl(entry) });
      }
    },

    mkdir: async (args) => {
      if (!args[0]) throw new Error('usage: mkdir <name>');
      for (const name of args) {
        const parent = cwd[cwd.length - 1];
        await api('https://www.googleapis.com/drive/v3/files?fields=id,name', {
          method: 'POST',
          body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parent.id] }),
        });
        invalidate(parent.id);
        print('out', `created ${name}/`);
      }
    },

    rm: async (args) => {
      const names = args.filter((a) => a !== '-r' && a !== '-rf' && a !== '-f');
      if (names.length === 0) throw new Error('usage: rm <name...>');
      for (const name of names) {
        const { stack, entry } = await resolve(name);
        await api(`https://www.googleapis.com/drive/v3/files/${entry.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ trashed: true }),
        });
        if (stack) invalidate(stack[stack.length - 1].id);
        print('out', `trashed ${entry.name}`);
      }
    },

    mv: async (args) => {
      if (args.length < 2) throw new Error('usage: mv <src...> <dest>');
      const destPath = args[args.length - 1];
      const sources = args.slice(0, -1);
      let destFolder = null;
      try {
        const { entry } = await resolve(destPath, 'folder');
        if (entry.mimeType === FOLDER_MIME) destFolder = entry;
        else throw new Error(`mv: ${destPath} already exists`);
      } catch (e) {
        if (!/No such file/.test(e.message)) throw e;
      }

      if (destFolder) {
        for (const src of sources) {
          const { stack, entry } = await resolve(src);
          const fromId = entry.parents?.[0] || stack?.[stack.length - 1].id;
          if (!fromId) throw new Error(`mv: ${src}: use the name, not a # from a list`);
          await api(
            `https://www.googleapis.com/drive/v3/files/${entry.id}?addParents=${destFolder.id}&removeParents=${fromId}&fields=id`,
            { method: 'PATCH', body: '{}' }
          );
          invalidate(fromId, destFolder.id);
          print('out', `${entry.name} → ${destFolder.name}/`);
        }
        return;
      }

      // Destination doesn't exist: rename (and possibly move) a single source.
      if (sources.length > 1) throw new Error(`mv: ${destPath}: No such folder`);
      const { stack, entry } = await resolve(sources[0]);
      const slash = destPath.lastIndexOf('/');
      const newName = destPath.slice(slash + 1);
      const fromId = stack?.[stack.length - 1].id || entry.parents?.[0];
      let url = `https://www.googleapis.com/drive/v3/files/${entry.id}?fields=id`;
      let toId = fromId;
      if (slash >= 0) {
        const { entry: parent } = await resolve(destPath.slice(0, slash) || '/', 'folder');
        if (parent.mimeType !== FOLDER_MIME) throw new Error(`mv: ${destPath}: Not a folder`);
        toId = parent.id;
        if (toId !== fromId) url += `&addParents=${toId}&removeParents=${fromId}`;
      }
      await api(url, { method: 'PATCH', body: JSON.stringify({ name: newName }) });
      invalidate(fromId, toId);
      print('out', `${entry.name} → ${destPath}`);
    },

    cp: async (args) => {
      if (!args[0]) throw new Error('usage: cp <src> [dest]');
      const { entry } = await resolve(args[0]);
      if (entry.mimeType === FOLDER_MIME) throw new Error('cp: copying folders is not supported');
      let parentId = cwd[cwd.length - 1].id;
      let name = `Copy of ${entry.name}`;
      if (args[1]) {
        try {
          const { entry: dest } = await resolve(args[1], 'folder');
          if (dest.mimeType !== FOLDER_MIME) throw new Error(`cp: ${args[1]} already exists`);
          parentId = dest.id;
          name = entry.name;
        } catch (e) {
          if (!/No such file/.test(e.message)) throw e;
          name = args[1];
        }
      }
      await api(`https://www.googleapis.com/drive/v3/files/${entry.id}/copy?fields=id,name`, {
        method: 'POST',
        body: JSON.stringify({ name, parents: [parentId] }),
      });
      invalidate(parentId);
      print('out', `copied ${entry.name} → ${name}`);
    },

    // tree [-d] [-L N] [-I "pat|pat"] [path]  — like the Unix tree; depth defaults to 2 to keep API calls down.
    tree: async (args) => {
      let dirsOnly = false;
      let maxDepth = 2;
      let ignore = null;
      let target = null;
      for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === '-d') dirsOnly = true;
        else if (a === '-L') maxDepth = parseInt(args[++i], 10);
        else if (a === '-I') ignore = args[++i];
        else if (/^-[dL]+\d*$/.test(a)) { // combined forms like -dL2
          if (a.includes('d')) dirsOnly = true;
          const n = a.match(/L(\d+)/)?.[1];
          if (n) maxDepth = parseInt(n, 10);
          else if (a.includes('L')) maxDepth = parseInt(args[++i], 10);
        } else target = a;
      }
      if (!Number.isInteger(maxDepth) || maxDepth < 1) throw new Error('tree: -L needs a number ≥ 1');
      if (maxDepth > 6) throw new Error('tree: -L is capped at 6 (each level is more Drive API calls)');
      // -I uses tree's glob syntax: * and ? wildcards, | between patterns.
      const ignoreRe = ignore
        ? new RegExp('^(?:' + ignore.split('|').map((p) =>
          p.replace(/[.+^${}()[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')).join('|') + ')$', 'i')
        : null;

      let root = { ...cwd[cwd.length - 1], mimeType: FOLDER_MIME };
      let rootPath = '/' + cwd.map((c) => c.name).join('/');
      if (target) {
        const res = await resolveTarget(target, 'folder');
        root = res.entry;
        if (root.mimeType !== FOLDER_MIME) throw new Error(`tree: ${target}: Not a folder`);
        // Full path (same spelling as pwd), so clicking nested entries works from any folder.
        const above = res.stack || (await ancestorsOf(root));
        rootPath = '/' + [...above, root].map((c) => c.name).join('/');
      }

      // Fetch level by level, listing sibling folders in parallel.
      const keep = (e) => (!dirsOnly || e.mimeType === FOLDER_MIME) && !(ignoreRe && ignoreRe.test(e.name));
      const children = new Map();
      let frontier = [root.id];
      for (let depth = 1; depth <= maxDepth && frontier.length; depth++) {
        const lists = await Promise.all(frontier.map((id) => listFolder(id, { fresh: true }).catch(() => [])));
        const next = [];
        frontier.forEach((id, i) => {
          const kept = lists[i].filter(keep);
          children.set(id, kept);
          kept.forEach((e) => { if (e.mimeType === FOLDER_MIME) next.push(e.id); });
        });
        frontier = next;
      }

      let dirs = 0;
      let files = 0;
      print('entry', '', { file: { ...root, fullPath: rootPath } });
      const walk = (id, prefix, path) => {
        const kids = children.get(id) || [];
        kids.forEach((e, i) => {
          const last = i === kids.length - 1;
          if (e.mimeType === FOLDER_MIME) dirs++; else files++;
          const fullPath = (path === '/' ? '' : path) + '/' + e.name;
          print('entry', prefix + (last ? '└── ' : '├── '), { file: { ...e, fullPath } });
          walk(e.id, prefix + (last ? '    ' : '│   '), fullPath);
        });
      };
      walk(root.id, '', rootPath);
      print('out', '');
      print('out', `${dirs} director${dirs === 1 ? 'y' : 'ies'}${dirsOnly ? '' : `, ${files} file${files === 1 ? '' : 's'}`}`);
    },

    recent: async (args = []) => {
      let type = 'all';
      let count = 10;
      for (const a of args) {
        const low = a.toLowerCase();
        if (low === 'sheets' || low === 'gsheets' || low === 'sheet' || low === '-s') type = 'sheets';
        else if (low === 'docs' || low === 'gdocs' || low === 'doc' || low === '-d') type = 'docs';
        else if (low === 'all' || low === '-a') type = 'all';
        else if (/^\d+$/.test(a)) count = Math.min(100, Math.max(1, parseInt(a, 10)));
        else throw new Error('usage: recent [docs|sheets] [N]');
      }
      const mimeClause =
        type === 'sheets' ? `mimeType='${SHEET_MIME}'`
        : type === 'docs' ? `mimeType='${DOC_MIME}'`
        : `(mimeType='${SHEET_MIME}' or mimeType='${DOC_MIME}')`;
      const q = encodeURIComponent(`${mimeClause} and trashed=false`);
      const data = await api(
        `https://www.googleapis.com/drive/v3/files?q=${q}&orderBy=viewedByMeTime+desc&pageSize=${count}&fields=files(id,name,mimeType,parents)`
      );
      printNumbered(data.files || []);
    },

    // find [-d] [-here] [-L N] <text>. Plain: all of Drive by name. -here: only under the current folder,
    // walking level by level (Drive can't query "all descendants"), so depth is capped like tree.
    find: async (args) => {
      let dirsOnly = false;
      let here = false;
      let maxDepth = 3;
      const words = [];
      for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === '-d') dirsOnly = true;
        else if (a === '-here') here = true;
        else if (a === '-L') maxDepth = parseInt(args[++i], 10);
        else words.push(a);
      }
      const text = words.join(' ');
      if (!text) throw new Error('usage: find [-d] [-here] [-L N] <text>');
      if (!Number.isInteger(maxDepth) || maxDepth < 1 || maxDepth > 6) throw new Error('find: -L needs a number from 1 to 6');

      if (!here) {
        const esc = text.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
        const q = encodeURIComponent(`name contains '${esc}' and trashed=false${dirsOnly ? ` and mimeType='${FOLDER_MIME}'` : ''}`);
        const data = await api(
          `https://www.googleapis.com/drive/v3/files?q=${q}&orderBy=viewedByMeTime+desc&pageSize=25&fields=files(id,name,mimeType,parents)`
        );
        printNumbered(data.files || []);
        return;
      }

      const LIMIT = 50;
      const needle = text.toLowerCase();
      const base = cwd.map((c) => c.name); // same spelling as pwd, for full paths
      const hits = [];
      let frontier = [{ id: cwd[cwd.length - 1].id, rel: [] }];
      for (let depth = 1; depth <= maxDepth && frontier.length && hits.length < LIMIT; depth++) {
        const lists = await Promise.all(frontier.map((f) => listFolder(f.id).catch(() => [])));
        const next = [];
        frontier.forEach((f, i) => {
          const parentPath = '/' + [...base, ...f.rel].join('/');
          lists[i].forEach((e) => {
            const isFolder = e.mimeType === FOLDER_MIME;
            if (e.name.toLowerCase().includes(needle) && (!dirsOnly || isFolder)) {
              hits.push({ ...e, parents: [f.id], fullPath: (parentPath === '/' ? '' : parentPath) + '/' + e.name, where: parentPath });
            }
            if (isFolder) next.push({ id: e.id, rel: [...f.rel, e.name] });
          });
        });
        frontier = next;
      }
      const shown = hits.slice(0, LIMIT);
      printNumbered(shown);
      if (shown.length) {
        print('out', `${shown.length}${hits.length > LIMIT ? '+' : ''} match${shown.length === 1 ? '' : 'es'} under ${pathString(cwd)}, up to ${maxDepth} level${maxDepth === 1 ? '' : 's'} deep (-L N goes deeper)`);
      }
    },
  };
  commands.echo = async (args) => print('out', args.join(' '));
  commands.alias = async (args) => {
    if (args.length === 0) {
      Object.entries(aliases).forEach(([k, v]) => print('out', `alias ${k}=${quoteArg(v)}`));
      return;
    }
    const def = args.join(' ');
    const eq = def.indexOf('=');
    if (eq <= 0) {
      if (aliases[def] === undefined) throw new Error(`alias: ${def}: not found`);
      print('out', `alias ${def}=${quoteArg(aliases[def])}`);
      return;
    }
    const name = def.slice(0, eq).trim();
    const value = def.slice(eq + 1).trim();
    if (!/^[\w.-]+$/.test(name)) throw new Error(`alias: invalid name: ${name}`);
    setAliases((prev) => ({ ...prev, [name]: value }));
  };
  commands.unalias = async (args) => {
    if (!args[0]) throw new Error('usage: unalias <name>');
    const missing = args.find((a) => aliases[a] === undefined);
    if (missing) throw new Error(`unalias: ${missing}: not found`);
    setAliases((prev) => {
      const next = { ...prev };
      args.forEach((a) => {
        if (DEFAULT_ALIASES[a] !== undefined) next[a] = null;
        else delete next[a];
      });
      return next;
    });
  };

  commands.pbpaste = async (args) => {
    if (args.join('') !== '>>$f') throw new Error('usage: pbpaste >> $f   (only appends)');
    // $f comes only from picking a file in Recent, and is forgotten on reload.
    if (!taggedFile) throw new Error('pbpaste: $f is not set. Pick a file in Recent first');
    // Read before any network call: browsers only allow this straight after the key press.
    await appendToTagged(await navigator.clipboard.readText());
  };

  const appendToTagged = async (text) => {
    const count = await appendToFile(api, taggedFile, text);
    print('out', `appended ${count} line${count === 1 ? '' : 's'} to "${taggedFile.name}"`);
  };

  // Pipe targets: take captured items, return the items to pass along.
  const itemText = (it) => it.text + (it.file ? it.file.name + (it.file.mimeType === FOLDER_MIME ? '/' : '') : '');
  const filters = {
    pbcopy: async (items) => {
      const text = items.map(itemText).join('\n');
      await navigator.clipboard.writeText(text);
      print('out', `(copied ${items.length} line${items.length === 1 ? '' : 's'} to clipboard)`, { dim: true });
      return [];
    },
    grep: async (items, args) => {
      const flags = args.filter((a) => /^-[iv]+$/.test(a)).join('');
      const pattern = args.filter((a) => !/^-[iv]+$/.test(a)).join(' ');
      if (!pattern) throw new Error('usage: grep [-i] [-v] <text>');
      const ci = flags.includes('i');
      const needle = ci ? pattern.toLowerCase() : pattern;
      return items.filter((it) => {
        const t = ci ? itemText(it).toLowerCase() : itemText(it);
        return t.includes(needle) !== flags.includes('v');
      });
    },
    head: async (items, args) => {
      const n = parseInt((args.find((a) => /^-?\d+$/.test(a)) || '10').replace('-', ''), 10);
      return items.slice(0, n);
    },
    tail: async (items, args) => {
      const n = parseInt((args.find((a) => /^-?\d+$/.test(a)) || '10').replace('-', ''), 10);
      return items.slice(-n);
    },
    wc: async (items) => [{ text: String(items.length) }],
  };

  // Expand aliases on the first word (repeatedly, with a guard against loops).
  const expand = (tokens) => {
    let out = tokens;
    const seen = new Set();
    while (out.length && aliases[out[0]] !== undefined && !seen.has(out[0])) {
      seen.add(out[0]);
      out = [...tokenize(aliases[out[0]]).tokens, ...out.slice(1)];
    }
    return out;
  };

  const recordCommand = (line) => {
    print('cmd', line, { prompt: pathString(cwd) });
    if (!line) return;
    historyRef.current = [...historyRef.current.filter((h) => h !== line), line].slice(-200);
    saveJSON(HISTORY_KEY, historyRef.current);
    historyIdxRef.current = -1;
  };

  const execute = async (action) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      await action();
      return true;
    } catch (e) {
      print('err', e.message);
      return false;
    } finally {
      busyRef.current = false;
      setBusy(false);
      // Keep keyboard focus on explorer controls when they initiated navigation.
      if (document.activeElement === inputRef.current || document.activeElement === document.body) {
        inputRef.current?.focus({ preventScroll: true });
      }
    }
  };

  // Run one command (with its pipes). Resolves to false if it failed.
  const runCommand = async (text) => {
    const stages = splitPipes(text).map((s) => expand(tokenize(s).tokens));
    if (stages.some((s) => s.length === 0)) { print('err', 'syntax error near "|"'); return false; }
    const [[cmd, ...args], ...pipeline] = stages;
    const fn = commands[cmd];
    if (!fn) { print('err', `${cmd}: command not found (try "help")`); return false; }
    const badFilter = pipeline.find(([f]) => !filters[f]);
    if (badFilter) { print('err', `${badFilter[0]}: can't be used after | (use pbcopy, grep, head, tail, wc)`); return false; }
    return execute(async () => {
      if (pipeline.length === 0) {
        await fn(args);
      } else {
        let items = [];
        captureRef.current = items;
        try { await fn(args); } finally { captureRef.current = null; }
        for (const [f, ...fargs] of pipeline) items = await filters[f](items, fargs);
        items.forEach((it) => (it.file ? print('entry', it.text, { file: it.file }) : print('out', it.text)));
      }
    });
  };

  // Run the first command now and queue the rest, so each one sees the folder the last one moved to.
  const runChain = async ([first, ...rest]) => {
    const ok = await runCommand(first.text);
    if (!ok) while (rest[0]?.before === '&&') rest.shift();
    if (rest.length) setQueued(rest);
  };

  useEffect(() => {
    if (!queued) return;
    setQueued(null);
    runChain(queued);
  }, [queued]); // eslint-disable-line react-hooks/exhaustive-deps

  const run = async (line) => {
    if (busyRef.current) return;
    const trimmed = line.trim();
    recordCommand(trimmed);
    const chain = splitChain(trimmed);
    if (chain.length) await runChain(chain);
  };

  const navigateTo = async (next, historyIndex) => {
    if (busyRef.current) return;
    recordCommand(`cd ${quoteArg(pathString(next))}`);
    // Use folder IDs directly: duplicate names and names containing slashes are valid in Drive.
    return execute(() => changeDirectory(next, historyIndex));
  };

  // A file picked from Recent: cd to the folder it lives in, without opening it.
  useEffect(() => {
    if (!goToFile) return;
    execute(async () => {
      const file = await api(`https://www.googleapis.com/drive/v3/files/${goToFile.id}?fields=id,parents&supportsAllDrives=true`);
      const folders = await ancestorsOf(file);
      if (!folders.length) throw new Error(`${goToFile.name}: it has no folder you can cd to (shared with you)`);
      recordCommand(`cd ${quoteArg(pathString(folders))}`);
      await changeDirectory(folders);
      print('out', `"${goToFile.name}" is in this folder`);
    });
  }, [goToFile]); // eslint-disable-line react-hooks/exhaustive-deps

  // The 🏷 button: the same as typing pbpaste >> $f, with the clipboard already being read.
  useEffect(() => {
    if (!pasteRequest || !taggedFile) return;
    if (busyRef.current) { print('err', 'pbpaste: the shell is busy. Click 🏷 again'); return; }
    recordCommand('pbpaste >> $f');
    execute(async () => appendToTagged(await pasteRequest.text));
  }, [pasteRequest]); // eslint-disable-line react-hooks/exhaustive-deps

  const jumpId = cwd[cwd.length - 1].id;
  useEffect(() => {
    if (jump === null || busy) return;
    let cancelled = false;
    listFolder(jumpId).then((files) => {
      if (cancelled || busyRef.current) return;
      const folders = files.filter((f) => f.mimeType === FOLDER_MIME);
      setJumpFolders({ id: jumpId, folders });
      const hit = findJump(jump, folders);
      if (!hit) return;
      const pending = { rest: hit.slash ? '' : hit.target.name.toLowerCase().slice(hit.typed.length), at: Date.now() };
      swallowRef.current = pending;
      setJump(swallow(pending, hit.rest));
      navigateTo([...cwd, { id: hit.target.id, name: hit.target.name }]).then((ok) => {
        pending.at = Date.now();
        if (ok === false) setJump((current) => (current === null ? null : ''));
      });
    }, (e) => {
      if (cancelled) return;
      print('err', e.message);
      setJump(null);
    });
    return () => { cancelled = true; };
  }, [jump, jumpId, busy, listFolder]); // eslint-disable-line react-hooks/exhaustive-deps

  const changeInput = (value) => {
    if (jump === null) {
      if (input === '' && value === '/') {
        swallowRef.current = { rest: '', at: 0 };
        setJump('');
      } else {
        setInput(value);
      }
      return;
    }
    if (jump !== '') { setJump(value); return; }
    const pending = swallowRef.current;
    if (Date.now() - pending.at > SWALLOW_MS) pending.rest = '';
    pending.at = Date.now();
    setJump(swallow(pending, value).replace(/^\/+/, ''));
  };

  const handleJumpKey = (e) => {
    if (e.key === 'Escape' || (e.ctrlKey && e.key.toLowerCase() === 'c')) {
      e.preventDefault();
      e.stopPropagation();
      setJump(null);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (jump) setJump(jump.endsWith('/') ? jump : jump + '/');
      else setJump(null);
    } else if (e.key === 'Backspace' && jump === '') {
      e.preventDefault();
      swallowRef.current.rest = '';
      if (!busy && cwd.length > 1) navigateTo(cwd.slice(0, -1));
    } else if (e.key === 'Tab' || e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
    }
  };

  const complete = async (reverse = false) => {
    // Already cycling and the input is still the candidate we filled in: Tab moves to the next one (Shift+Tab back).
    const cycle = cycleRef.current;
    if (cycle && cycle.list[cycle.idx] === input) {
      cycle.idx = (cycle.idx + (reverse ? cycle.list.length - 1 : 1)) % cycle.list.length;
      setInput(cycle.list[cycle.idx]);
      return;
    }
    cycleRef.current = null;
    const { tokens, lastStart, endsWithSpace } = tokenize(input);
    if (tokens.length === 0 || (tokens.length === 1 && !endsWithSpace)) {
      const partial = tokens[0] || '';
      const matches = [...new Set([...Object.keys(commands), ...Object.keys(aliases)])].filter((c) => c.startsWith(partial));
      if (matches.length === 1) setInput(matches[0] + ' ');
      else if (matches.length > 1) print('out', matches.join('  '));
      return;
    }
    const partial = endsWithSpace ? '' : tokens[tokens.length - 1];
    const slash = partial.lastIndexOf('/');
    const dirPart = slash >= 0 ? partial.slice(0, slash + 1) : '';
    const namePart = partial.slice(slash + 1).toLowerCase();
    try {
      let dirId = cwd[cwd.length - 1].id;
      if (dirPart) {
        const { entry } = await resolve(dirPart === '/' ? '/' : dirPart.replace(/\/$/, ''), 'folder');
        if (entry.mimeType !== FOLDER_MIME) return;
        dirId = entry.id;
      }
      const matches = (await listFolder(dirId)).filter((e) => e.name.toLowerCase().startsWith(namePart));
      if (matches.length === 0) return;
      const withSlash = (e) => dirPart + e.name + (e.mimeType === FOLDER_MIME ? '/' : '');
      if (matches.length === 1) {
        const done = withSlash(matches[0]);
        setInput(input.slice(0, lastStart) + quoteArg(done) + (done.endsWith('/') ? '' : ' '));
        return;
      }
      // Extend to the longest common prefix, then list the candidates.
      let prefix = matches[0].name;
      for (const m of matches) {
        while (!m.name.toLowerCase().startsWith(prefix.toLowerCase())) prefix = prefix.slice(0, -1);
      }
      if (prefix.length > namePart.length) {
        setInput(input.slice(0, lastStart) + quoteArg(dirPart + prefix));
        return;
      }
      // Can't extend further: list the candidates once, fill in the first, and let more Tabs cycle.
      print('grid', '', { files: matches });
      const head = input.slice(0, lastStart);
      const list = matches.map((e) => {
        const done = withSlash(e);
        return head + quoteArg(done) + (done.endsWith('/') ? '' : ' ');
      });
      const idx = reverse ? list.length - 1 : 0;
      cycleRef.current = { list, idx };
      setInput(list[idx]);
    } catch {
      /* no completion */
    }
  };

  const handleKeyDown = (e) => {
    if (jump !== null) { handleJumpKey(e); return; }
    const hist = historyRef.current;
    if (e.key === 'Enter') {
      e.preventDefault();
      if (busy) return;
      const line = input;
      setInput('');
      run(line);
    } else if (e.key === 'Tab') {
      e.preventDefault();
      complete(e.shiftKey);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (hist.length === 0) return;
      const idx = historyIdxRef.current === -1 ? hist.length - 1 : Math.max(0, historyIdxRef.current - 1);
      historyIdxRef.current = idx;
      setInput(hist[idx]);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (historyIdxRef.current === -1) return;
      const idx = historyIdxRef.current + 1;
      if (idx >= hist.length) { historyIdxRef.current = -1; setInput(''); }
      else { historyIdxRef.current = idx; setInput(hist[idx]); }
    } else if (e.key.toLowerCase() === 'l' && e.ctrlKey) {
      e.preventDefault();
      setLines([]);
    } else if (e.key.toLowerCase() === 'c' && e.ctrlKey && e.target.selectionStart === e.target.selectionEnd) {
      // Like zsh: abandon the line. Only text selected inside the input keeps Ctrl+C as a normal copy
      // (a stray selection elsewhere on the page used to block this).
      e.preventDefault();
      print('cmd', input + '^C', { prompt: pathString(cwd) });
      setInput('');
      historyIdxRef.current = -1;
      cycleRef.current = null;
    }
  };

  // Clicking an entry: folders cd into it, files open directly in Google Drive (like right-click).
  const clickEntry = async (event, f) => {
    if (f.mimeType !== FOLDER_MIME) {
      openEntryInWindow(event, f);
      return;
    }
    if (busy) return;
    let target = f.fullPath;
    if (!target && f.id && f.parents) {
      try {
        const chain = await ancestorsOf(f);
        // Under My Drive: the same path pwd would show. Anywhere else (shared items): the item's link, which cd accepts.
        target = chain[0]?.id === 'root' ? '/' + [...chain.map((c) => c.name), f.name].join('/') : driveUrl(f);
      } catch {
        target = driveUrl(f);
      }
    }
    run(`cd ${quoteArg(target || f.name)}`);
  };

  const openEntryInWindow = (event, file) => {
    if (file.mimeType === FOLDER_MIME) return;
    event?.preventDefault();
    event?.stopPropagation();
    const url = driveUrl(file);
    // Open synchronously from the gesture, using the same editor/viewer URLs as gdopen.
    window.open(url, '_blank', 'noopener,noreferrer,popup,width=1200,height=800');
    print('link', `→ ${file.name}  `, { url });
  };

  const renderName = (f) => (
    <>
      <span
        className={`term-entry ${f.mimeType === FOLDER_MIME ? 'term-folder' : 'term-file'}`}
        onClick={(event) => clickEntry(event, f)}
        onContextMenu={(event) => openEntryInWindow(event, f)}
        title={f.mimeType === FOLDER_MIME ? 'cd' : 'open in Google Drive'}
      >
        {iconFor(f.mimeType)} {f.name}{f.mimeType === FOLDER_MIME ? '/' : ''}
      </span>
      {f.where && <span style={{ opacity: 0.55 }}>{`  in ${f.where}`}</span>}
    </>
  );

  return (
    <div className={`term${notesOpen ? ' has-notes' : ''}`} onClick={(e) => { if (!window.getSelection()?.toString() && e.target === e.currentTarget) inputRef.current?.focus(); }}>
      <div className="term-header">
        <span>drive shell</span>
        <div className="term-header-actions">
          <button type="button" className="term-notes-toggle" aria-expanded={notesOpen} aria-controls="drive-folder-notes" onClick={() => setNotesOpen(open => !open)}>{notesOpen ? 'Hide folder notes' : 'Read folder notes'}</button>
          <button
            type="button"
            className="term-explorer-toggle"
            aria-expanded={explorerOpen}
            aria-controls="drive-explorer"
            onClick={() => setExplorerOpen((open) => !open)}
          >{explorerOpen ? 'Hide explorer' : 'Show explorer'}</button>
          <button
            className="copy-btn"
            onClick={async () => {
              const text = lines.map((l) => {
                if (l.type === 'cmd') return `${l.prompt} $ ${l.text}`;
                if (l.type === 'grid') return l.files.map((f) => f.name + (f.mimeType === FOLDER_MIME ? '/' : '')).join('  ');
                if (l.type === 'entry') return l.text + l.file.name + (l.file.mimeType === FOLDER_MIME ? '/' : '') + (l.file.where ? `  in ${l.file.where}` : '');
                if (l.type === 'link') return l.text + l.url;
                return l.text;
              }).join('\n');
              await navigator.clipboard.writeText(text);
              print('out', '(copied terminal output to clipboard)', { dim: true });
            }}
            title="Copy terminal output to clipboard"
          >
            Copy
          </button>
          {onClose && <button className="term-close" onClick={onClose} title="Close">×</button>}
        </div>
      </div>
      <div className="term-navigation">
        <div className="term-navigation-controls" role="group" aria-label="Folder navigation">
          <button type="button" className="term-nav-button" aria-label="Back" title="Previous folder" disabled={busy || navigation.index === 0} onClick={() => navigateTo(navigation.entries[navigation.index - 1], navigation.index - 1)}>←</button>
          <button type="button" className="term-nav-button" aria-label="Forward" title="Next folder" disabled={busy || navigation.index === navigation.entries.length - 1} onClick={() => navigateTo(navigation.entries[navigation.index + 1], navigation.index + 1)}>→</button>
          <button type="button" className="term-nav-button" aria-label="Up one folder" title="Parent folder (cd ..)" disabled={busy || cwd.length === 1} onClick={() => navigateTo(cwd.slice(0, -1))}>↑</button>
        </div>
        <nav className="term-breadcrumbs" aria-label="Current folder path">
          {cwd.map((folder, index) => (
            <React.Fragment key={folder.id}>
              {index > 0 && <span className="term-breadcrumb-separator" aria-hidden="true">/</span>}
              <button
                type="button"
                className="term-breadcrumb"
                title={'/' + cwd.slice(0, index + 1).map((part) => part.name).join('/')}
                aria-current={index === cwd.length - 1 ? 'page' : undefined}
                disabled={busy}
                onClick={() => navigateTo(cwd.slice(0, index + 1))}
              >{folder.name}</button>
            </React.Fragment>
          ))}
        </nav>
      </div>
      <div className={`term-workspace${explorerOpen ? ' has-explorer' : ''}`}>
        {explorerOpen && (
          <DriveExplorer
            key={cwd[cwd.length - 1].id}
            cwd={cwd}
            parentListing={parentListing}
            listing={listing}
            busy={busy}
            onNavigate={navigateTo}
            onOpenInWindow={openEntryInWindow}
            onOpen={(file, event) => openEntryInWindow(event, file)}
            onRefresh={() => invalidate(cwd[cwd.length - 1].id)}
          />
        )}
        <div className="term-body" ref={scrollRef} onClick={() => { if (!window.getSelection()?.toString()) inputRef.current?.focus(); }}>
          {lines.map((l, i) => {
            if (l.type === 'cmd') {
              return (
                <div key={i} className="term-line">
                  <span className="term-prompt">{l.prompt} $</span> {l.text}
                </div>
              );
            }
            if (l.type === 'grid') {
              return (
                <div key={i} className="term-grid">
                  {l.files.map((f) => <span key={f.id}>{renderName(f)}</span>)}
                </div>
              );
            }
            if (l.type === 'link') {
              return (
                <div key={i} className="term-line">
                  {l.text}<a className="term-link" href={l.url} target="_blank" rel="noopener noreferrer">{l.url}</a>
                </div>
              );
            }
            if (l.type === 'entry') {
              return <div key={i} className="term-line">{l.text}{renderName(l.file)}</div>;
            }
            return <div key={i} className={`term-line ${l.type === 'err' ? 'term-err' : ''} ${l.dim ? 'term-dim' : ''}`}>{l.text}</div>;
          })}
          <div className="term-input-row">
            <span className="term-prompt">{pathString(cwd)} {jump === null ? '$' : 'jump /'}</span>
            <input
              ref={inputRef}
              className="term-input"
              aria-label="Drive shell command"
              value={jump ?? input}
              onChange={(e) => changeInput(e.target.value)}
              onKeyDown={handleKeyDown}
              spellCheck={false}
              autoComplete="off"
              autoCapitalize="off"
              placeholder={busy ? 'working…' : jump === null ? '' : 'type a folder name · Backspace up · Esc done'}
            />
          </div>
          {jump !== null && jumpFolders.id === jumpId && (
            <div className="term-line term-dim term-jump-matches">
              {jumpFolders.folders.filter((f) => f.name.toLowerCase().startsWith(jump.toLowerCase()))
                .map((f) => f.name + '/').join('  ') || (jump ? `no folder starts with "${jump}"` : 'no folders here')}
            </div>
          )}
        </div>
      </div>
      <div id="drive-folder-notes" ref={notesRef}>
        {notesOpen && visible && <DriveNotesFeed
          key={cwd[cwd.length - 1].id}
          folder={cwd[cwd.length - 1]}
          path={pathString(cwd)}
          files={listing.id === cwd[cwd.length - 1].id ? listing.files : []}
          loading={listing.id !== cwd[cwd.length - 1].id || listing.loading}
          error={listing.id === cwd[cwd.length - 1].id ? listing.error : ''}
          ensureFreshToken={ensureFreshToken}
          readingPreferences={readingPreferences}
          onRefresh={() => invalidate(cwd[cwd.length - 1].id)}
          onNavigate={folder => navigateTo([...cwd, { id: folder.id, name: folder.name }])}
        />}
      </div>
    </div>
  );
};

export default DriveTerminal;
