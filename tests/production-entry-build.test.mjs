import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, access, mkdtemp, mkdir, writeFile, stat, utimes, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createContext, SourceTextModule, SyntheticModule } from 'node:vm';
import { dirname, resolve, basename } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { root, manifestPath, readProductionModules } from './helpers/production-entry-fixture.mjs';

test('manifest 唯一登记主入口，生产分包依赖完整、内容哈希匹配且可隔离加载', async () => {
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const cacheMatch = /^dist\/qqj-app\.js\?v=(\d{4})(\d{2})(\d{2})\.([1-9]\d*)-([a-f0-9]{16})$/.exec(manifest.js);
  assert.ok(cacheMatch, '生产 bundle 必须使用日期、递增序号与内容哈希组成的 cache key');
  const [, year, month, day] = cacheMatch;
  const cacheDate = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  assert.equal(cacheDate.toISOString().slice(0, 10), `${year}-${month}-${day}`, 'cache key 必须包含合法日期');
  assert.equal(manifest.generate_interceptor, 'qqj_v3_recall_interceptor');
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/u);
  const notice = await readFile(resolve(dirname(manifestPath), manifest.update_notice), 'utf8');
  assert.equal(/^## (\d+\.\d+\.\d+)\b/mu.exec(notice)?.[1], manifest.version, '更新说明首个版本与 manifest 一致');
  assert.equal(typeof manifest.author, 'string', 'TT 2.2.0 installer requires author');
  assert.ok(manifest.author.length > 0);
  const bundlePath = resolve(process.env.QQJ_TEST_BUNDLE ?? resolve(root, manifest.js.split('?')[0]));
  const modules = await readProductionModules(bundlePath);
  const startup = new Set();
  function visitStatic(path) {
    if (startup.has(path)) return;
    startup.add(path);
    for (const specifier of modules.get(path).staticImports.filter(value => value.startsWith('.'))) visitStatic(resolve(dirname(path), specifier));
  }
  visitStatic(bundlePath);
  const lazyGeometry = [...modules.keys()].find(path => basename(path).startsWith('qianchuang-static~qianchuang-view-'));
  const lazyView = [...modules.keys()].find(path => basename(path).startsWith('qianchuang-view-'));
  assert.ok(lazyGeometry && lazyView, '千窗视图与重几何单独交付');
  assert.ok(!startup.has(lazyGeometry) && !startup.has(lazyView), '首屏静态依赖无千窗重几何及视图');
  assert.equal(manifest.hooks.chatSurface, 'registerChatSurface');
  const bundleSource = modules.get(bundlePath).source;
  const allSources = [...modules.values()].map(module => module.source).join('\n');
  const bundleDigest = createHash('sha256').update(bundleSource).digest('hex');
  assert.equal(cacheMatch[5], bundleDigest.slice(0, 16), 'manifest cache key 必须随实际 bundle 内容变化，禁止漏 bump 假通过');
  for (const marker of [manifest.version, 'prepareStep', 'qianshiCandidates', 'Graphology 检测到重复图边。', 'DataCloneError']) {
    assert.equal(allSources.includes(marker), true, `生产 bundle 缺少候选版本或安全准备诊断字段：${marker}`);
  }
  for (const [id, sha] of Object.entries({
    'campus-compact': '9df73cb508142b44c7a4b707a705340f56e51eb952f9a2ac568fb29313a1269d',
    'campus-garden': '1822119617df62f4d3bb282ecec7762548d16f7e13f4e0e9e139d44a36744dd9',
    'campus-university': '39f454986fb30ba515e0ad1a617761e95b986ee46fd8b0ae758f80f0b3cbe2e0',
  })) {
    assert.ok(allSources.includes(id) && allSources.includes(sha), `校园内置注册未进入生产bundle：${id}`);
    assert.equal(createHash('sha256').update(await readFile(resolve(root, 'assets/maps-library/' + id + '.svg'))).digest('hex'), sha);
  }
  await assert.rejects(access(resolve(root, 'dist/index.js')));
  await assert.rejects(access(resolve(root, 'src/ui/v3-floor-cards.js')));
  await assert.rejects(access(resolve(root, 'src/v3/chat-fork-migrator.js')));
  assert.equal(allSources.includes('createV3ChatForkMigrator'), false, '生产 bundle 不得残留跨聊天记忆搬运器');
  assert.equal(allSources.includes('qqj-v3-floor-card'), false, '生产 bundle 不得残留楼内卡片 DOM/CSS');
  for (const marker of ['qianqianjie-demo', 'identity-cards', 'identity-personas', 'chat-meta', 'initial-relation-generation', 'people-foundation']) {
    assert.equal(allSources.includes(marker), false, `bundle 残留 V1 标记：${marker}`);
  }

  const eventHandlers = new Map();
  let aiCalls = 0;
  let backendCalls = 0;
  let metadataWrites = 0;
  let registrations = 0;
  const host = {
    characterId: 0,
    groupId: null,
    chatId: 'host-chat',
    characters: [{ avatar: 'char.png', name: '角色' }],
    userAvatar: 'me.png',
    chatMetadata: {},
    chat: [],
    saveMetadata: async () => { metadataWrites += 1; },
    getRequestHeaders: () => ({}),
    constants: { promptTypes: { IN_CHAT: 1 }, promptRoles: { SYSTEM: 0 } },
    setExtensionPrompt() {},
    eventTypes: { CHAT_CHANGED: 'chat', PERSONA_CHANGED: 'persona', MESSAGE_SENT: 'sent', MESSAGE_RECEIVED: 'received' },
    eventSource: { on: (name, handler) => eventHandlers.set(name, handler) },
    registerExtensionApi: () => { registrations += 1; },
    generateTask: async () => { aiCalls += 1; throw new Error('isolation load must not call AI'); },
  };
  const context = createContext({
    console,
    crypto: globalThis.crypto,
    TextEncoder,
    TextDecoder,
    URL,
    URLSearchParams,
    AbortController,
    DOMException,
    structuredClone,
    setTimeout,
    clearTimeout,
    fetch: async () => { backendCalls += 1; throw new Error('isolation load must not fetch'); },
    SillyTavern: { getContext: () => host },
  });
  const cache = new Map();
  const synthetic = (identifier, exports) => new SyntheticModule(Object.keys(exports), function initialize() {
    for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
  }, { context, identifier });
  async function load(identifier) {
    identifier = pathToFileURL(fileURLToPath(identifier)).href;
    if (cache.has(identifier)) return cache.get(identifier);
    const path = fileURLToPath(identifier);
    const hostPath = new URL(identifier).pathname.replace(new RegExp('^/[A-Za-z]:'), '');
    let module;
    if (hostPath === '/scripts/personas.js') module = synthetic(identifier, { user_avatar: 'me.png', getUserAvatar: name => '/User Avatars/' + name });
    else if (hostPath === '/scripts/utils.js') module = synthetic(identifier, { download: async () => assert.fail('隔离加载不应下载文件') });
    else if (hostPath === '/scripts/user.js') module = synthetic(identifier, { getCurrentUserHandle: () => 'isolated-test-user' });
    else if (hostPath === '/lib.js') module = synthetic(identifier, { showdown: {}, DOMPurify: {}, localforage: { INDEXEDDB: 'INDEXEDDB', createInstance: () => ({ async ready() {}, async getItem() { return null; }, async setItem() {}, async removeItem() {}, async keys() { return []; } }) } });
    else if (hostPath === '/scripts/power-user.js') module = synthetic(identifier, { power_user: { persona_description: '' } });
    else if (hostPath === '/scripts/extensions.js') module = synthetic(identifier, { extension_settings: { qianqianjie: { pluginEnabled: false }, 'schedule-planner': {} }, extensionTypes: {}, extensionNames: [] });
    else if (hostPath === '/script.js') module = synthetic(identifier, { is_send_press: false, saveSettingsDebounced() {}, getRequestHeaders: () => ({}) });
    else if (hostPath === '/scripts/group-chats.js') module = synthetic(identifier, { is_group_generating: false });
    else if (hostPath === '/scripts/world-info.js') module = synthetic(identifier, { loadWorldInfo: async () => null, selected_world_info: [], world_info: {}, world_info_case_sensitive: false, world_info_match_whole_words: false, world_names: [] });
    else module = new SourceTextModule(await readFile(path, 'utf8'), { context, identifier });
    cache.set(identifier, module);
    return module;
  }
  const entryPath = process.env.QQJ_TEST_BUNDLE ? resolve(process.env.QQJ_TEST_BUNDLE) : bundlePath;
  const entry = await load(pathToFileURL(entryPath).href);
  await entry.link((specifier, referencing) => load(new URL(specifier, referencing.identifier).href));
  assert.deepEqual((entry.moduleRequests || []).map(item => item.specifier).filter(specifier => specifier.startsWith('/') && specifier !== '/scripts/power-user.js'), ['/scripts/personas.js', '/scripts/extensions.js', '/script.js', '/scripts/group-chats.js', '/scripts/world-info.js', '/lib.js', '/scripts/user.js', '/scripts/utils.js']);
  await entry.evaluate();
  await new Promise(resolvePromise => setImmediate(resolvePromise));
  assert.equal(entry.status, 'evaluated');
  for (const path of startup) assert.equal(cache.get(pathToFileURL(path).href)?.status, 'evaluated', '首屏实际静态依赖已求值 ' + path);
  assert.equal(cache.has(pathToFileURL(lazyGeometry).href), false);
  assert.equal(cache.has(pathToFileURL(lazyView).href), false);
  assert.equal(typeof entry.namespace.registerChatSurface, 'function');
  entry.namespace.registerChatSurface();
  assert.equal(aiCalls, 0);
  assert.equal(backendCalls, 0);
  assert.equal(metadataWrites, 0);
  assert.equal(registrations, 0);
  assert.equal(typeof eventHandlers.get('chat'), 'function');
  assert.equal(typeof eventHandlers.get('persona'), 'function');
  assert.equal(typeof eventHandlers.get('sent'), 'function');
  assert.equal(typeof eventHandlers.get('received'), 'function');
  eventHandlers.get('chat')();
  eventHandlers.get('persona')();
  eventHandlers.get('sent')();
  eventHandlers.get('received')();
  await new Promise(resolvePromise => setImmediate(resolvePromise));
  assert.equal(aiCalls, 0);
  assert.equal(backendCalls, 0);
  assert.equal(metadataWrites, 0);
  const viewModule = await load(pathToFileURL(lazyView).href);
  await viewModule.link((specifier, referencing) => load(new URL(specifier, referencing.identifier).href));
  await viewModule.evaluate();
  assert.equal(cache.get(pathToFileURL(lazyGeometry).href)?.status, 'evaluated');
});

test('分包构建逐文件保mtime、素材先于入口且失败不提前替换旧入口', async t => {
  const { writeBuildOutputs, resolveOutputDirectory } = await import('../tools/build.mjs');
  assert.equal(resolveOutputDirectory(), resolve(root, 'dist'));
  assert.throws(() => resolveOutputDirectory(root));
  assert.throws(() => resolveOutputDirectory(dirname(root)));
  assert.throws(() => resolveOutputDirectory(resolve(root, 'src')));
  const directory = await mkdtemp(resolve(tmpdir(), 'qqj-build-publish-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const material = { type: 'chunk', fileName: 'qianchuang-static-unchanged.js', code: 'static-original', isEntry: false };
  const entry = { type: 'chunk', fileName: 'qqj-app.js', code: 'entry-original', isEntry: true };
  await writeFile(resolve(directory, 'old-in-use.js'), 'old-page-resource');
  assert.deepEqual((await writeBuildOutputs([entry, material], directory)).written, [material.fileName, entry.fileName]);
  const oldTime = new Date('2020-01-02T03:04:05Z');
  for (const file of [entry, material]) await utimes(resolve(directory, file.fileName), oldTime, oldTime);
  const before = await stat(resolve(directory, material.fileName));
  assert.deepEqual((await writeBuildOutputs([entry, material], directory)).written, []);
  assert.equal((await stat(resolve(directory, entry.fileName))).mtimeMs, oldTime.getTime());
  const changed = await writeBuildOutputs([{ ...entry, code: 'entry-changed' }, material], directory);
  assert.deepEqual(changed.written, [entry.fileName]);
  const after = await stat(resolve(directory, material.fileName));
  assert.equal(after.mtimeMs, before.mtimeMs); assert.equal(after.ino, before.ino);
  assert.equal(await readFile(resolve(directory, 'old-in-use.js'), 'utf8'), 'old-page-resource');
  await assert.rejects(writeBuildOutputs([{ ...entry, fileName: '../escape.js' }], directory));
  await mkdir(resolve(directory, 'qianchuang-static-blocked.js'));
  await assert.rejects(writeBuildOutputs([{ ...entry, code: 'must-not-publish' }, { ...material, fileName: 'qianchuang-static-blocked.js' }], directory));
  assert.equal(await readFile(resolve(directory, entry.fileName), 'utf8'), 'entry-changed');
  const nextMaterial = { ...material, fileName: 'qianchuang-static-new-content.js', code: 'static-changed' };
  assert.deepEqual((await writeBuildOutputs([{ ...entry, code: 'entry-next' }, nextMaterial], directory)).written, [nextMaterial.fileName, entry.fileName]);
  assert.equal(await readFile(resolve(directory, nextMaterial.fileName), 'utf8'), 'static-changed');
  assert.equal(await readFile(resolve(directory, material.fileName), 'utf8'), 'static-original');
});

test('慢速：分包原构建重复执行保素材属性，仅提示词变化只写核心且素材名和完整SHA稳定', async t => {
  const { buildPlugin, writeBuildOutputs } = await import('../tools/build.mjs');
  const entryPath = resolve(process.env.QQJ_TEST_BUNDLE ?? resolve(root, 'dist/qqj-app.js'));
  const modules = await readProductionModules(entryPath);
  const materialPath = [...modules.keys()].find(path => basename(path).startsWith('qianchuang-static~qianchuang-view-'));
  assert.ok(materialPath);
  const entrySource = modules.get(entryPath).source;
  assert.doesNotMatch(entrySource, /^\/\/#region .*\/node_modules\/graphology(?:\/|-utils\/)/mu);
  const directory = await mkdtemp(resolve(tmpdir(), 'qqj-build-stable-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeBuildOutputs([...modules].map(([path, value]) => ({ type: 'chunk', fileName: basename(path), code: value.source, isEntry: path === entryPath })), directory);
  const oldTime = new Date('2020-02-03T04:05:06Z');
  for (const path of modules.keys()) await utimes(resolve(directory, basename(path)), oldTime, oldTime);
  const before = await stat(resolve(directory, basename(materialPath)));
  const repeated = await buildPlugin({ outDir: directory });
  assert.deepEqual(repeated.written, [], '相同输入的正常npm build底层必须不改文件');
  const { CSE_PROMPT_VERSION } = await import('../src/v3/cse-engine.js');
  const changed = await buildPlugin({ outDir: directory, plugins: [{ name: 'offline-prompt-change', transform(code, id) {
    if (id.endsWith('/src/v3/cse-engine.js')) return code.replace(CSE_PROMPT_VERSION, `${CSE_PROMPT_VERSION}-offline-cache-probe`);
  } }] });
  assert.deepEqual(changed.written, ['qqj-app.js']);
  const after = await stat(resolve(directory, basename(materialPath)));
  assert.equal(after.mtimeMs, before.mtimeMs); assert.equal(after.ino, before.ino);
  assert.equal(createHash('sha256').update(await readFile(resolve(directory, basename(materialPath)))).digest('hex'), modules.get(materialPath).sha256);
  assert.notEqual(createHash('sha256').update(await readFile(resolve(directory, 'qqj-app.js'))).digest('hex'), modules.get(entryPath).sha256);
});

test('分包主入口和稳定素材同层URL保持SVG按需相对读取', async () => {
  const { createGenericMapLoader } = await import('../src/ui/qianchuang-map-loader.js');
  const { createCityMapLoader } = await import('../src/ui/qianchuang-city-maps.js');
  const entryPath = resolve(process.env.QQJ_TEST_BUNDLE ?? resolve(root, 'dist/qqj-app.js'));
  const modules = await readProductionModules(entryPath);
  for (const file of modules.keys()) {
    const moduleUrl = 'https://offline.invalid/scripts/extensions/third-party/Renamed/dist/' + basename(file), calls = [];
    const options = { moduleUrl, fetchImpl: async url => { calls.push(String(url)); return { ok: true, text: async () => '<svg></svg>' }; } };
    const generic = createGenericMapLoader(options), city = createCityMapLoader(options);
    assert.equal(calls.length, 0, '创建loader不提前下载SVG');
    await generic('campus-compact'); await city('seoul');
    assert.ok(calls.some(url => url.startsWith('https://offline.invalid/scripts/extensions/third-party/Renamed/assets/maps-library/campus-compact.svg?v=')));
    assert.ok(calls.some(url => url.startsWith('https://offline.invalid/scripts/extensions/third-party/Renamed/assets/maps-real/seoul.svg?v=')));
  }
});
