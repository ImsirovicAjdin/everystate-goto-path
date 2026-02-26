const vscode = require('vscode');
const path = require('path');
const fs = require('fs');

/**
 * EveryState Go To Path
 *
 * Provides Ctrl+Click (Go to Definition) for {store.path} interpolations
 * in EveryState component files. Finds the matching key in the nearest
 * store.js and jumps to the exact line.
 */

// Match {some.dot.path} inside JS strings (single or double quoted, or template literals)
const INTERPOLATION_RE = /\{([a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*)\}/g;

/**
 * Walk up from a file to find the nearest store.js
 */
function findStoreFile(fromFile) {
  let dir = path.dirname(fromFile);
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!root) return null;

  // Walk up at most 10 levels
  for (let i = 0; i < 10; i++) {
    const candidate = path.join(dir, 'store.js');
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir || !dir.startsWith(root)) break;
    dir = parent;
  }
  return null;
}

/**
 * Parse store.js and build a map of dot-paths to line numbers.
 *
 * Handles nested object literals like:
 *   const initialState = {
 *     state: {
 *       quotes: [...],
 *       selectedAuthor: '',
 *     },
 *     ui: {
 *       toggleLabel: '📊 Show Stats',
 *     }
 *   };
 *
 * Produces: { 'state.quotes': 3, 'state.selectedAuthor': 4, 'ui.toggleLabel': 7, ... }
 */
function parseStorePaths(storeFilePath) {
  const text = fs.readFileSync(storeFilePath, 'utf-8');
  const lines = text.split('\n');
  const pathMap = {};

  // Simple brace-tracking parser
  const keyStack = [];
  let braceDepth = 0;
  let inObject = false;

  // Detect the start of the initial state object
  // Common patterns: createEveryState({, createEventState({, export default {, const x = {
  const objectStartRe = /(?:createEveryState|createEventState|export\s+default)\s*\(\s*\{|(?:const|let|var)\s+\w+\s*=\s*\{/;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    // Detect object start
    if (!inObject && objectStartRe.test(line)) {
      inObject = true;
      braceDepth = 0;
      // Count opening braces on this line
      for (const ch of line) {
        if (ch === '{') braceDepth++;
        if (ch === '}') braceDepth--;
      }
      continue;
    }

    if (!inObject) continue;

    // Try to match a key on this line: "someKey:" or "'someKey':" or "\"someKey\":"
    const keyMatch = trimmed.match(/^(['"]?)([a-zA-Z_]\w*)\1\s*:/);

    if (keyMatch) {
      const key = keyMatch[2];

      // Build the full dot-path
      // keyStack tracks keys at each brace depth
      // Trim the stack to current depth - 1 (the key belongs at current depth)
      while (keyStack.length >= braceDepth) {
        keyStack.pop();
      }
      keyStack.push(key);

      const fullPath = keyStack.join('.');
      pathMap[fullPath] = i; // 0-indexed line number

      // Check if this line opens a new nested object
      const afterColon = trimmed.slice(trimmed.indexOf(':') + 1).trim();
      if (afterColon.startsWith('{') || afterColon.startsWith('[{')) {
        // Count braces on this line
        for (const ch of line) {
          if (ch === '{') braceDepth++;
          if (ch === '}') braceDepth--;
        }
      }
    } else {
      // No key match — just track braces
      for (const ch of line) {
        if (ch === '{') braceDepth++;
        if (ch === '}') {
          braceDepth--;
          // Pop the key stack when leaving a brace level
          while (keyStack.length >= braceDepth && keyStack.length > 0) {
            keyStack.pop();
          }
        }
      }
    }

    // If we've closed all braces, we're done with the object
    if (braceDepth <= 0) {
      inObject = false;
    }
  }

  return pathMap;
}

/**
 * Find the {path} token at the cursor position in a line
 */
function getPathAtPosition(lineText, charPos) {
  INTERPOLATION_RE.lastIndex = 0;
  let match;
  while ((match = INTERPOLATION_RE.exec(lineText)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (charPos >= start && charPos <= end) {
      return {
        path: match[1],
        range: { start, end }
      };
    }
  }
  return null;
}

/**
 * Also match plain string values like:
 *   forEach: 'state.authors'
 *   bind: 'state.searchTerm'
 *   onClick: 'intent.selectAuthor(author)'
 *   text: 'author'
 */
function getPlainPathAtPosition(lineText, charPos) {
  // Match string values in component specs: key: 'some.dot.path'
  const plainRe = /['"]([a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*)(?:\([^)]*\))?['"]/g;
  let match;
  while ((match = plainRe.exec(lineText)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (charPos >= start && charPos <= end) {
      return {
        path: match[1],
        range: { start: start + 1, end: start + 1 + match[1].length }
      };
    }
  }
  return null;
}

/**
 * Find intent/subscribe targets in JS files near the store.
 * Scans for patterns like: store.subscribe('intent.toggleStats', ...)
 * Returns a map of { 'intent.toggleStats': { file, line } }
 */
function findSubscribeTargets(storeDir) {
  const targetMap = {};
  const jsFiles = ['intents.js', 'policies.js', 'derived.js', 'app.js'];

  for (const filename of jsFiles) {
    const filePath = path.join(storeDir, filename);
    if (!fs.existsSync(filePath)) continue;

    const text = fs.readFileSync(filePath, 'utf-8');
    const lines = text.split('\n');

    // Match store.subscribe('some.path', or subscribe('some.path',
    const subRe = /(?:store\.)?subscribe\(['"]([a-zA-Z_*]\w*(?:\.[a-zA-Z_*]\w*)*)['"]\s*,/g;

    for (let i = 0; i < lines.length; i++) {
      subRe.lastIndex = 0;
      let match;
      while ((match = subRe.exec(lines[i])) !== null) {
        const subPath = match[1];
        // Store the first occurrence (most specific)
        if (!targetMap[subPath]) {
          targetMap[subPath] = { file: filePath, line: i };
        }
      }
    }
  }

  return targetMap;
}

/**
 * Parse imports from a JS file.
 * Returns a map of { identifierName: resolvedFilePath }
 */
function parseImports(filePath) {
  const importMap = {};
  const text = fs.readFileSync(filePath, 'utf-8');
  const dir = path.dirname(filePath);

  // Match multi-line imports: import { name, name2 } from './path.js'
  // [^}]+ matches across newlines
  const importRe = /import\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g;

  let match;
  while ((match = importRe.exec(text)) !== null) {
    const names = match[1].split(',').map(s => s.trim()).filter(Boolean);
    const importPath = match[2];
    const resolved = path.resolve(dir, importPath);

    for (const name of names) {
      // Handle 'name as alias'
      const parts = name.split(/\s+as\s+/);
      const localName = (parts[1] || parts[0]).trim();
      importMap[localName] = resolved;
    }
  }

  return importMap;
}

/**
 * Find component registry keys in components.js near the store.
 * Scans for patterns like: 'app.detail.bar': appDetailBar
 * Returns a map of { 'app.detail.bar': { file, line } }
 */
function findComponentKeys(storeDir) {
  const targetMap = {};
  const candidates = ['components.js'];

  for (const filename of candidates) {
    const filePath = path.join(storeDir, filename);
    if (!fs.existsSync(filePath)) continue;

    const text = fs.readFileSync(filePath, 'utf-8');
    const lines = text.split('\n');

    // Match 'dot.path.key': value or "dot.path.key": value
    const keyRe = /['"]([a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*)['"]\s*:/g;

    for (let i = 0; i < lines.length; i++) {
      keyRe.lastIndex = 0;
      let match;
      while ((match = keyRe.exec(lines[i])) !== null) {
        const compPath = match[1];
        if (!targetMap[compPath]) {
          targetMap[compPath] = { file: filePath, line: i };
        }
      }
    }
  }

  return targetMap;
}

// Cache parsed stores to avoid re-parsing on every click
const storeCache = new Map();
const subscribeCache = new Map();
const componentCache = new Map();

function getCachedStorePaths(storeFile) {
  const stat = fs.statSync(storeFile);
  const cached = storeCache.get(storeFile);
  if (cached && cached.mtime === stat.mtimeMs) {
    return cached.pathMap;
  }
  const pathMap = parseStorePaths(storeFile);
  storeCache.set(storeFile, { pathMap, mtime: stat.mtimeMs });
  return pathMap;
}

function getCachedSubscribeTargets(storeDir) {
  // Simple time-based cache (refresh every 2 seconds)
  const cached = subscribeCache.get(storeDir);
  const now = Date.now();
  if (cached && (now - cached.time) < 2000) {
    return cached.targetMap;
  }
  const targetMap = findSubscribeTargets(storeDir);
  subscribeCache.set(storeDir, { targetMap, time: now });
  return targetMap;
}

function getCachedComponentKeys(storeDir) {
  const cached = componentCache.get(storeDir);
  const now = Date.now();
  if (cached && (now - cached.time) < 2000) {
    return cached.targetMap;
  }
  const targetMap = findComponentKeys(storeDir);
  componentCache.set(storeDir, { targetMap, time: now });
  return targetMap;
}

class EventStateDefinitionProvider {
  provideDefinition(document, position) {
    const line = document.lineAt(position.line).text;
    const charPos = position.character;
    const currentFile = document.uri.fsPath;

    // Try interpolation {path} first, then plain string path
    let found = getPathAtPosition(line, charPos);
    if (!found) {
      found = getPlainPathAtPosition(line, charPos);
    }
    if (!found) return null;

    const dotPath = found.path;
    const originRange = new vscode.Range(
      position.line, found.range.start,
      position.line, found.range.end
    );

    // Helper: create a LocationLink that never points to the current file
    function makeLink(targetFile, targetLine) {
      if (targetFile === currentFile) return null;
      const targetUri = vscode.Uri.file(targetFile);
      const targetPos = new vscode.Position(targetLine, 0);
      const targetRange = new vscode.Range(targetPos, targetPos);
      return { originSelectionRange: originRange, targetUri, targetRange, targetSelectionRange: targetRange };
    }

    // Find store.js
    const storeFile = findStoreFile(currentFile);
    if (!storeFile) return null;

    const storeDir = path.dirname(storeFile);

    // 1. Check exact subscribe targets (intent.toggleStats → intents.js:39)
    const subscribeTargets = getCachedSubscribeTargets(storeDir);

    if (subscribeTargets[dotPath]) {
      const target = subscribeTargets[dotPath];
      const link = makeLink(target.file, target.line);
      if (link) return [link];
    }

    // 2. Check component registry (children references like 'app.detail.bar')
    const componentKeys = getCachedComponentKeys(storeDir);
    if (componentKeys[dotPath]) {
      const target = componentKeys[dotPath];

      // If we're INSIDE components.js, follow through to the source file
      if (currentFile === target.file) {
        const registryLine = document.lineAt(target.line).text;
        const valMatch = registryLine.match(/['"][^'"]+['"]\s*:\s*([a-zA-Z_]\w*)/);
        if (valMatch) {
          const identifier = valMatch[1];
          const imports = parseImports(target.file);
          if (imports[identifier]) {
            let sourceFile = imports[identifier];
            if (sourceFile.endsWith('index.js') && fs.existsSync(sourceFile)) {
              const barrelImports = parseImports(sourceFile);
              if (barrelImports[identifier]) {
                sourceFile = barrelImports[identifier];
              }
            }
            if (fs.existsSync(sourceFile)) {
              const link = makeLink(sourceFile, 0);
              if (link) return [link];
            }
          }
        }
      }

      const link = makeLink(target.file, target.line);
      if (link) return [link];
    }

    // 3. Fall back to store.js paths
    const pathMap = getCachedStorePaths(storeFile);

    let lineNum = pathMap[dotPath];

    if (lineNum === undefined) {
      const parts = dotPath.split('.');
      if (parts.length > 1) {
        const subPath = parts.slice(1).join('.');
        lineNum = pathMap[subPath];
      }
    }

    if (lineNum === undefined) {
      const parts = dotPath.split('.');
      const lastKey = parts[parts.length - 1];
      for (const [p, ln] of Object.entries(pathMap)) {
        if (p === lastKey || p.endsWith('.' + lastKey)) {
          lineNum = ln;
          break;
        }
      }
    }

    if (lineNum !== undefined) {
      const link = makeLink(storeFile, lineNum);
      if (link) return [link];
    }

    // 4. Last resort: wildcard subscribe match
    const dotParts = dotPath.split('.');
    if (dotParts.length >= 2) {
      const wildcardPath = dotParts[0] + '.*';
      if (subscribeTargets[wildcardPath]) {
        const target = subscribeTargets[wildcardPath];
        const link = makeLink(target.file, target.line);
        if (link) return [link];
      }
    }

    return null;
  }
}

function activate(context) {
  const provider = new EventStateDefinitionProvider();

  // Register for JS and TS files
  const selector = [
    { language: 'javascript', scheme: 'file' },
    { language: 'typescript', scheme: 'file' },
  ];

  context.subscriptions.push(
    vscode.languages.registerDefinitionProvider(selector, provider)
  );

  // Invalidate cache when store files change
  const watcher = vscode.workspace.createFileSystemWatcher('**/store.js');
  watcher.onDidChange((uri) => storeCache.delete(uri.fsPath));
  watcher.onDidCreate((uri) => storeCache.delete(uri.fsPath));
  watcher.onDidDelete((uri) => storeCache.delete(uri.fsPath));
  context.subscriptions.push(watcher);

  // Invalidate subscribe cache when intent/policy files change
  const subWatcher = vscode.workspace.createFileSystemWatcher('**/{intents,policies,derived,app}.js');
  subWatcher.onDidChange((uri) => subscribeCache.delete(path.dirname(uri.fsPath)));
  subWatcher.onDidCreate((uri) => subscribeCache.delete(path.dirname(uri.fsPath)));
  subWatcher.onDidDelete((uri) => subscribeCache.delete(path.dirname(uri.fsPath)));
  context.subscriptions.push(subWatcher);

  // Invalidate component cache when components.js changes
  const compWatcher = vscode.workspace.createFileSystemWatcher('**/components.js');
  compWatcher.onDidChange((uri) => componentCache.delete(path.dirname(uri.fsPath)));
  compWatcher.onDidCreate((uri) => componentCache.delete(path.dirname(uri.fsPath)));
  compWatcher.onDidDelete((uri) => componentCache.delete(path.dirname(uri.fsPath)));
  context.subscriptions.push(compWatcher);

  console.log('EveryState Go To Path extension activated');
}

function deactivate() {
  storeCache.clear();
  subscribeCache.clear();
  componentCache.clear();
}

module.exports = { activate, deactivate };
