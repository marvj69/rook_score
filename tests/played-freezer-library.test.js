const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const src = path.join(__dirname, '../js/modules/12-saved-games-library.js');

test('played freezer lists separately, resumes by stable id, and only removes after confirmation', () => {
  const solo = { id: 'solo-A', kind: 'solo', at: 10, names: ['A', 'B', 'C', 'D'], scores: [10, 30] };
  const online = { id: 'online-B', kind: 'online', at: 20, names: ['Ella', 'F', 'G', 'H'], scores: [50, 0] };
  const invalid = { ...solo, id: "'bad" };
  const concurrent = { ...solo, id: 'shared-C', kind: 'shared' };
  const key = 'localOnly:playedRookFreezer';
  const storage = new Map([[key, [solo, online, invalid]], ['freezerGames', [{ id: 'manual' }]]]);
  const list = { innerHTML: '' };
  let action, prompt;
  const env = vm.createContext({
    document: { getElementById: id => id === 'playedRookFreezerList' ? list : null },
    getLocalStorage: (name, fallback) => storage.get(name) ?? fallback,
    setLocalStorage: (name, value) => storage.set(name, value),
    foldLibrarySearchText: s => s.toLowerCase(),
    escapeHtmlValue: s => s,
    openConfirmationModal: (message, yes) => { prompt = message; action = yes; },
    closeConfirmationModal: () => {},
    renderHomeScreen: () => {},
  });
  vm.runInContext(readFileSync(src, 'utf8') + '\nfunction buildLibraryTeamRow(_side, name, score) { return `<div>${name} ${score}</div>`; }', env);
  assert.equal(vm.runInContext("renderPlayedRookFreezerList('', 'newest')", env), 2);
  assert.match(list.innerHTML, /Play Rook · This device only/);
  assert.match(list.innerHTML, /#thaw=online-B[^]*#thaw=solo-A/);
  assert.match(list.innerHTML, /Rejoin/);
  assert.match(list.innerHTML, /Resume/);
  assert.equal(vm.runInContext("renderPlayedRookFreezerList('ella', 'newest')", env), 1);
  assert.doesNotMatch(list.innerHTML, /#thaw=solo-A/);
  vm.runInContext("removePlayedRookFreezerEntry('online-B')", env);
  assert.match(prompt, /online table stays open/i);
  assert.deepEqual(storage.get(key), [solo, online, invalid]);
  storage.set(key, [solo, online, invalid, concurrent]);
  action();
  assert.deepEqual([...storage.get(key)], [solo, invalid, concurrent]);
  assert.deepEqual(storage.get('freezerGames'), [{ id: 'manual' }]);
});
