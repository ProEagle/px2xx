// node --experimental-vm-modules --test tests/issue-8.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const properties = manifest.contributes.configuration.properties;

// 每个用例使用独立的扩展宿主，只有 vscode 由宿主提供，其余模块从源码加载。
async function loadExtension(vscode) {
    const context = vm.createContext({ console });
    const host = new vm.SyntheticModule(Object.keys(vscode), function () {
        for (const [name, value] of Object.entries(vscode)) this.setExport(name, value);
    }, { context });
    const modules = new Map();
    function load(url) {
        if (!modules.has(url.href)) {
            const code = stripTypeScriptTypes(readFileSync(url, 'utf8'), { mode: 'transform', sourceMap: false });
            modules.set(url.href, new vm.SourceTextModule(code, { context, identifier: url.href }));
        }
        return modules.get(url.href);
    }
    const entry = load(new URL('../src/extension.ts', import.meta.url));
    await entry.link((name, parent) => {
        if (name === 'vscode') return host;
        if (!name.startsWith('.')) throw new Error(`Unexpected import: ${name}`);
        return load(new URL(`${name}.ts`, parent.identifier));
    });
    await entry.evaluate();
    return entry.namespace;
}

async function start() {
    const settings = Object.fromEntries(Object.entries(properties).map(([key, prop]) => [key, prop.default]));
    const subscriptions = [];
    const registrations = [];
    const commandRegistrations = [];
    const listeners = new Set();
    const listenerDisposables = [];
    let reads = 0;
    const extension = await loadExtension({
        workspace: {
            getConfiguration(section) {
                assert.equal(section, 'px2xx');
                reads++;
                // 返回独立快照，修改设置不能直接改变已经发给扩展的对象。
                const snapshot = {};
                for (const key of Object.keys(properties)) snapshot[key.slice(section.length + 1)] = settings[key];
                return Object.freeze({ ...snapshot, get: key => snapshot[key] });
            },
            onDidChangeConfiguration(listener) {
                listeners.add(listener);
                const disposable = { dispose: () => listeners.delete(listener) };
                listenerDisposables.push(disposable);
                return disposable;
            },
        },
        languages: {
            registerCompletionItemProvider(language, provider) {
                const disposable = { dispose() {} };
                registrations.push({ language, provider, disposable });
                return disposable;
            },
        },
        commands: {
            registerTextEditorCommand(command, callback) {
                const disposable = { dispose() {} };
                commandRegistrations.push({ command, callback, disposable });
                return disposable;
            },
        },
        Position: class { constructor(line, character) { this.line = line; this.character = character; } },
        Range: class { constructor(start, end) { this.start = start; this.end = end; } },
        CompletionItem: class { constructor(label, kind) { this.label = label; this.kind = kind; } },
        CompletionItemKind: { Snippet: 14 },
    });
    extension.activate({ subscriptions });
    return {
        provider: registrations.find(item => item.language === 'css').provider,
        registrations, commandRegistrations, subscriptions, listenerDisposables,
        get reads() { return reads; },
        change(key, value) {
            settings[key] = value;
            const event = { affectsConfiguration: section => key === section || key.startsWith(`${section}.`) };
            for (const listener of listeners) listener(event);
        },
    };
}

async function expectHints(provider, px, expected) {
    const line = `width: ${px}px;`;
    const document = { getText: range => line.slice(range.start.character, range.end.character) };
    const position = { character: line.length - 1, with: (_, character) => ({ character }) };
    const items = await provider.provideCompletionItems(document, position, {});
    assert.deepStrictEqual(Array.from(items, item => [item.label, item.insertText]),
        expected.map(text => [`${px}px -> ${text}`, text]));
}

test('issue #8: changing width refreshes vw and rem on the same provider', async () => {
    const { provider, change } = await start();
    await expectHints(provider, 75, ['10vw', '11.2444vh', '1rem', '75xx']);
    change('px2xx.width', 375);
    await expectHints(provider, 75, ['20vw', '11.2444vh', '2rem', '75xx']);
});

test('successive width changes use the latest value without reactivation', async () => {
    const { provider, change } = await start();
    change('px2xx.width', 375);
    change('px2xx.width', 1000);
    await expectHints(provider, 75, ['7.5vw', '11.2444vh', '0.75rem', '75xx']);
});

test('precision, height and custom units refresh as well', async () => {
    const { provider, change } = await start();
    await expectHints(provider, 10, ['1.3333vw', '1.4993vh', '0.1333rem', '10xx']);
    change('px2xx.toFixedNum', 2);
    await expectHints(provider, 10, ['1.33vw', '1.5vh', '0.13rem', '10xx']);
    change('px2xx.height', 400);
    change('px2xx.customXX', '2%unit');
    await expectHints(provider, 10, ['1.33vw', '2.5vh', '0.13rem', '20unit']);
});

test('unrelated changes do not read px2xx settings again', async () => {
    const host = await start();
    host.change('editor.fontSize', 16);
    await expectHints(host.provider, 75, ['10vw', '11.2444vh', '1rem', '75xx']);
    assert.equal(host.reads, 1);
});

test('settings changes do not register extra providers', async () => {
    const { provider, registrations, change } = await start();
    change('px2xx.width', 375);
    change('px2xx.width', 1000);
    change('px2xx.toFixedNum', 2);
    assert.deepStrictEqual(registrations.map(item => item.language).sort(),
        ['css', 'html', 'less', 'sass', 'scss', 'stylus', 'vue']);
    for (const item of registrations) assert.strictEqual(item.provider, provider);
});

test('one configuration listener is subscribed and can be disposed', async () => {
    const host = await start();
    assert.equal(host.listenerDisposables.length, 1);
    const [listener] = host.listenerDisposables;
    assert.equal(host.subscriptions.length, 9);
    for (const disposable of [listener, ...host.registrations.map(item => item.disposable), ...host.commandRegistrations.map(item => item.disposable)]) {
        assert.equal(host.subscriptions.filter(item => item === disposable).length, 1);
    }
    listener.dispose();
    host.change('px2xx.width', 375);
    assert.equal(host.reads, 1);
    await expectHints(host.provider, 75, ['10vw', '11.2444vh', '1rem', '75xx']);
});

test('px2xx command is registered and converts all px in the document', async () => {
    const host = await start();
    assert.deepStrictEqual(host.commandRegistrations.map(item => item.command), ['extension.px2xx']);
    const [registration] = host.commandRegistrations;
    const text = 'width: 75px; height: 10px;';
    const edits = [];
    const document = {
        lineCount: 1,
        lineAt: () => ({ range: { end: { character: text.length } } }),
        getText: () => text,
    };
    const textEditor = { document, selection: { isEmpty: true } };
    registration.callback(textEditor, { replace: (range, value) => edits.push({ range, value }) });
    assert.equal(edits.length, 1);
    assert.equal(edits[0].value, 'width: 10vw; height: 1.3333vw;');
    host.change('px2xx.width', 375);
    edits.length = 0;
    registration.callback(textEditor, { replace: (range, value) => edits.push({ range, value }) });
    assert.equal(edits[0].value, 'width: 20vw; height: 2.6667vw;');
});
