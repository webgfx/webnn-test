const { test } = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');

const utilPath = require.resolve('../src/util');
const moduleInfo = {
    ModuleName: 'onnxruntime.dll',
    FileName: 'C:\\test-runtime\\onnxruntime.dll',
    ProductVersion: '1.0'
};
const rootCreationDate = '2026-12-18T12:00:00.1234567Z';
const browserRoot = (pid = 100, creationDate = rootCreationDate) => ({
    ProcessId: pid,
    ParentProcessId: process.pid,
    CommandLine: 'msedge.exe',
    CreationDate: creationDate
});
const gpu = (pid, parentPid, flags = '', creationDate = '2026-12-18T12:00:01.0000000Z') => ({
    ProcessId: pid,
    ParentProcessId: parentPid,
    CommandLine: `msedge.exe --type=gpu-process ${flags}`,
    CreationDate: creationDate
});

function createRunner(t, execSync) {
    t.mock.method(childProcess, 'execSync', execSync);
    delete require.cache[utilPath];
    const { WebNNRunner } = require(utilPath);
    t.after(() => { delete require.cache[utilPath]; });
    const runner = new WebNNRunner({});
    runner.browserRootPid = 100;
    runner.browserRootCreationDate = rootCreationDate;
    return runner;
}

for (const flags of ['', '--webnn-ort-ignore-ep-blocklist']) {
    test(`DLL inspection ignores unrelated GPU processes when test flags are ${flags ? 'present' : 'absent'}`, async t => {
        const runner = createRunner(t, command => {
            if (command.startsWith('Get-CimInstance')) {
                assert.match(command, /Select-Object ProcessId,ParentProcessId,CommandLine,@\{N='CreationDate'/);
                assert.match(command, /CreationDate.ToUniversalTime\(\).ToString\('o'\)/);
                return JSON.stringify([
                    browserRoot(),
                    gpu(201, 200),
                    gpu(301, 300, '--webnn-ort-ignore-ep-blocklist'),
                    { ProcessId: 102, ParentProcessId: 100, CommandLine: 'msedge.exe --type=renderer' },
                    gpu(101, 100, flags)
                ]);
            }
            assert.match(command, /Get-Process -Id 101 /);
            return JSON.stringify(moduleInfo);
        });
        const result = await runner.checkOnnxruntimeDlls('msedge.exe', 0);
        assert.equal(result.found, true);
        assert.deepEqual(result.modules, [moduleInfo]);
    });
}

test('DLL inspection never reads unrelated modules when the owned GPU process is missing', async t => {
    const runner = createRunner(t, command => {
        assert.match(command, /^Get-CimInstance/);
        return JSON.stringify([browserRoot(), gpu(201, 200, '--webnn-ort-ignore-ep-blocklist')]);
    });
    assert.deepEqual(await runner.checkOnnxruntimeDlls('msedge.exe', 0), {
        found: false,
        error: 'GPU process for test browser (root PID: 100) not found'
    });
});

test('DLL inspection retries discovery and uses the replacement GPU process', async t => {
    let queries = 0;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const runner = createRunner(t, command => {
        if (command.startsWith('Get-CimInstance')) {
            queries++;
            return JSON.stringify([browserRoot(), queries === 1 ? gpu(201, 200) : gpu(103, 100)]);
        }
        assert.match(command, /Get-Process -Id 103 /);
        return JSON.stringify(moduleInfo);
    });
    const pending = runner.checkOnnxruntimeDlls('msedge.exe', 1);
    t.mock.timers.tick(2000);
    assert.equal((await pending).found, true);
    assert.equal(queries, 2);
});

test('DLL inspection rediscovers the Node-launched browser when its root PID was cleared', async t => {
    const runner = createRunner(t, command => {
        if (command.startsWith('powershell -ExecutionPolicy')) {
            const script = fs.readFileSync(/-File "([^"]+)"/.exec(command)[1], 'utf8');
            assert.ok(script.includes(`$_.ParentProcessId -eq ${process.pid}`));
            assert.match(script, /Sort-Object CreationDate -Descending/);
            assert.match(script, /Select-Object -First 1 ProcessId,@\{N='CreationDate'/);
            assert.match(script, /CreationDate.ToUniversalTime\(\).ToString\('o'\)/);
            return JSON.stringify(browserRoot());
        }
        if (command.startsWith('Get-CimInstance')) return JSON.stringify([browserRoot(), gpu(101, 100)]);
        assert.match(command, /Get-Process -Id 101 /);
        return JSON.stringify(moduleInfo);
    });
    runner.browserRootPid = null;
    runner.browserRootCreationDate = null;
    assert.equal((await runner.checkOnnxruntimeDlls('msedge.exe', 0)).found, true);
    assert.equal(runner.browserRootPid, 100);
    assert.equal(runner.browserRootCreationDate, rootCreationDate);
});

test('DLL inspection fails explicitly when the test browser root cannot be identified', async t => {
    const runner = createRunner(t, command => {
        assert.match(command, /^powershell -ExecutionPolicy/);
        return '';
    });
    runner.browserRootPid = null;
    assert.deepEqual(await runner.checkOnnxruntimeDlls('msedge.exe', 0), {
        found: false,
        error: 'Test browser root PID not found; cannot identify its GPU process'
    });
});

test('a browser restart tracks the replacement root PID so cleanup and DLL checks follow it', async t => {
    const killed = [];
    const replacementCreationDate = '2026-12-18T12:01:00.0000000Z';
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const runner = createRunner(t, command => {
        if (command.startsWith('taskkill')) { killed.push(command); return ''; }
        assert.match(command, /^powershell -ExecutionPolicy/);
        return JSON.stringify(browserRoot(200, replacementCreationDate));
    });
    runner.browserProcessName = 'msedge.exe';
    runner.launchNewBrowser = async () => {
        assert.equal(runner.browserRootPid, null);
        assert.equal(runner.browserRootCreationDate, null);
        return { context: {}, page: {} };
    };
    const pending = runner.restartBrowserAndContext();
    t.mock.timers.tick(3000);
    await pending;
    assert.deepEqual(killed, ['taskkill /F /T /PID 100']);
    assert.equal(runner.browserRootPid, 200);
    assert.equal(runner.browserRootCreationDate, replacementCreationDate);
});

for (const state of ['missing', 'reused', 'missing creation time']) {
    test(`DLL inspection fails closed when the recorded root is ${state}`, async t => {
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const runner = createRunner(t, command => {
            assert.match(command, /^Get-CimInstance/, 'must not rediscover the root or inspect modules');
            const root = browserRoot();
            if (state === 'reused') root.CreationDate = '2026-12-18T12:00:00.1234568Z';
            if (state === 'missing creation time') delete root.CreationDate;
            return JSON.stringify([
                ...(state === 'missing' ? [] : [root]),
                gpu(101, 100)
            ]);
        });
        const pending = runner.checkOnnxruntimeDlls('msedge.exe', 1);
        t.mock.timers.tick(2000);
        assert.deepEqual(await pending, {
            found: false,
            error: 'Test browser root (PID: 100) exited or its creation time changed; cannot verify its GPU process'
        });
        assert.equal(runner.browserRootCreationDate, rootCreationDate);
    });
}

for (const creationDate of ['2026-12-18T12:00:00.1234566Z', null]) {
    test(`DLL inspection rejects a GPU process with an older or missing creation time (${creationDate})`, async t => {
        const runner = createRunner(t, command => {
            assert.match(command, /^Get-CimInstance/, 'must not inspect unverified modules');
            return JSON.stringify([browserRoot(), gpu(101, 100, '', creationDate)]);
        });
        assert.deepEqual(await runner.checkOnnxruntimeDlls('msedge.exe', 0), {
            found: false,
            error: 'GPU process for test browser (root PID: 100) not found'
        });
    });
}

test('DLL inspection skips stale children and accepts a GPU process created at the root timestamp', async t => {
    const runner = createRunner(t, command => {
        if (command.startsWith('Get-CimInstance')) {
            return JSON.stringify([
                browserRoot(),
                gpu(101, 100, '', '2026-12-18T12:00:00.1234566Z'),
                gpu(102, 100, '', rootCreationDate)
            ]);
        }
        assert.match(command, /Get-Process -Id 102 /);
        return JSON.stringify(moduleInfo);
    });
    assert.equal((await runner.checkOnnxruntimeDlls('msedge.exe', 0)).found, true);
});

test('DLL inspection fails closed when only a PID was recorded', async t => {
    const runner = createRunner(t, () => assert.fail('must not capture a potentially reused PID as a new identity'));
    runner.browserRootCreationDate = null;
    assert.deepEqual(await runner.checkOnnxruntimeDlls('msedge.exe', 0), {
        found: false,
        error: 'Test browser root creation time not recorded; cannot verify its GPU process'
    });
});
